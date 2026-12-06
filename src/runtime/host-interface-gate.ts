// Pure legacy-page compatibility gate (SPEC "旧页面调用本 App 宿主的规则").
// An old page attaches its public startup markers to host and service calls:
// `x-aiapp-page-release` (the release id that served the page) and
// `x-aiapp-host-interface` (the host interface version that page was built
// against). Both markers are public navigation-scoped evidence: they never
// carry identity or admission, and they can never select a historical backend.
// The gate only compares them against the CURRENTLY resolved release:
//   - the page release must be a live (non-revoked) release of the same App
//     and environment (verified by the caller against the catalog);
//   - the claimed interface version must equal the current release's lock
//     version, where a host-less release locks version `null` and a page built
//     without a host export claims the literal `null`.
// Any foreign/revoked page release, any version drift (including export
// removal), or any unreadable claim is a `reload-required` verdict the caller
// answers with `409 { error: 'reload_required' }` before dispatching. A
// request without the markers skips the gate entirely: header-less callers
// keep the plain pre-marker behavior.
import type { CompositionLock } from '../contracts/index.js';
import { negotiateLockHostInterfaceVersion } from '../contracts/compat.js';

export const PAGE_RELEASE_HEADER = 'x-aiapp-page-release';
export const HOST_INTERFACE_HEADER = 'x-aiapp-host-interface';

/**
 * The page's interface claim parsed once from the raw header value: absent
 * (no header), `no-host` (literal "null"), `version` (decimal digits), or
 * `unreadable` (anything else — fail closed).
 */
export type HostInterfaceClaim =
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'version'; readonly version: number }
  | { readonly kind: 'no-host' };

export type HostInterfaceGateVerdict = { readonly gate: 'allow' | 'reload-required' };

export interface HostInterfaceGateInput {
  /** The page's `x-aiapp-page-release` claim, or null when the header is absent. */
  readonly pageReleaseId: string | null;
  /**
   * Catalog verdict for the claimed page release: true = live release of this
   * App and environment, false = missing, revoked, or foreign; null when no
   * header was present so nothing needed verifying.
   */
  readonly pageReleaseVerified: boolean | null;
  readonly claim: HostInterfaceClaim;
  /** The current release's lock interface version (null when it has no host export). */
  readonly currentHostInterfaceVersion: number | null;
}

/**
 * The lock's host interface version, negotiated through the explicit
 * compatibility-surface tolerance: C-track locks carry
 * `hostInterfaceVersion: number | null`; an OLDER lock without the field
 * negotiates as 1 when it has a host export and null when it does not. A
 * present but non-numeric field falls back to the same rule (never throws).
 */
export function lockHostInterfaceVersion(lock: CompositionLock): number | null {
  const raw: unknown = lock.hostInterfaceVersion;
  const hasHostExport = lock.artifacts.some((artifact) => artifact.role === 'host-module');
  return negotiateLockHostInterfaceVersion(raw, hasHostExport);
}

/** Parse the `x-aiapp-host-interface` header value onto a claim. */
export function parseHostInterfaceClaim(raw: string | null): HostInterfaceClaim {
  if (raw === null) return { kind: 'absent' };
  const value = raw.trim();
  if (value === 'null') return { kind: 'no-host' };
  if (/^\d+$/.test(value)) {
    const version = Number(value);
    if (Number.isSafeInteger(version) && version >= 1) {
      return { kind: 'version', version };
    }
  }
  return { kind: 'unreadable' };
}

export function evaluateHostInterfaceGate(input: HostInterfaceGateInput): HostInterfaceGateVerdict {
  if (input.pageReleaseId !== null && (input.pageReleaseId.trim().length === 0 || input.pageReleaseVerified !== true)) {
    return { gate: 'reload-required' };
  }
  const current = input.currentHostInterfaceVersion;
  switch (input.claim.kind) {
    case 'absent':
      break;
    case 'no-host':
      if (current !== null) return { gate: 'reload-required' };
      break;
    case 'unreadable':
      return { gate: 'reload-required' };
    case 'version':
      if (input.claim.version !== current) return { gate: 'reload-required' };
      break;
    default: {
      const exhaustive: never = input.claim;
      return exhaustive;
    }
  }
  return { gate: 'allow' };
}
