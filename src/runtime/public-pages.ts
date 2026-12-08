// Runtime routing and validation helpers for author-selected static public
// pages (`lock.publicPages` + `public-page:<normalized-path>` artifacts).
//
// Deliberately self-contained and structurally typed against `CompositionLock`
// so the runtime stays compatible with both historical locks (no `publicPages`
// field) and F11 locks declaring explicit `publicPages` entries.
//
// Invariants:
// - Purely static HTML delivery: never invokes the host loader or executor.
// - Never shadows built-in runtime routes (`/`, `/detail`, `/sitemap.xml`,
//   `/assets/*`, `/host/*`, `/service/*`, `/_aiapp/*`).
// - Exact normalized-path matching only (no trailing-slash aliasing, no prefix
//   fallback, no implicit discovery of unmapped `public-page:*` artifacts).
// - Fail-closed consistency: every `lock.publicPages` entry must pair with a
//   matching `public-page:<path>` HTML artifact with identical digest in
//   `lock.artifacts`.
import type { ArtifactRecord, CompositionLock, Digest } from '../contracts/index.js';

export const PUBLIC_PAGE_ROLE_PREFIX = 'public-page:';

const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const PRINTABLE_NON_WS_ASCII_RE = /^[\x21-\x7E]+$/;
const FORBIDDEN_PATH_CHARS_RE = /[?#\\<>"%]/;

const RESERVED_EXACT_PATHS = new Set<string>(['/', '/detail', '/sitemap.xml']);
const RESERVED_PREFIX_PATHS: readonly string[] = ['/assets', '/host', '/service', '/_aiapp'];

/** Structural view of one entry in `CompositionLock.publicPages`. */
export interface LockPublicPageEntry {
  readonly path: string;
  readonly artifactDigest: Digest;
}

/** Result of resolving a request `pathname` against a release's `lock.publicPages`. */
export type PublicPageResolution =
  | {
      readonly status: 'matched';
      readonly path: string;
      readonly role: string;
      readonly artifactDigest: Digest;
    }
  | { readonly status: 'not-found' }
  | { readonly status: 'invalid-lock'; readonly reason: string };

/** Build the locked artifact role name for a normalized public page path. */
export function publicPageArtifactRole(normalizedPath: string): string {
  return `${PUBLIC_PAGE_ROLE_PREFIX}${normalizedPath}`;
}

/** True when `pathname` collides with a built-in runtime route or namespace. */
function isReservedPublicPagePath(pathname: string): boolean {
  if (RESERVED_EXACT_PATHS.has(pathname)) return true;
  for (const prefix of RESERVED_PREFIX_PATHS) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

/**
 * True when `pathname` is a safe, normalized public page route:
 * - starts with `/` and is not `/`
 * - no trailing `/`, no empty segments (`//`), no `.` or `..` segments
 * - printable non-whitespace ASCII, no `?`, `#`, `\`, `<`, `>`, `"`
 * - does not collide with built-in runtime routes or namespaces
 */
export function isValidPublicPagePath(pathname: string): boolean {
  if (pathname.length < 2 || !pathname.startsWith('/') || pathname.endsWith('/')) {
    return false;
  }
  if (!PRINTABLE_NON_WS_ASCII_RE.test(pathname) || FORBIDDEN_PATH_CHARS_RE.test(pathname)) {
    return false;
  }
  const segments = pathname.slice(1).split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      return false;
    }
  }
  return !isReservedPublicPagePath(pathname);
}

function isHtmlMediaType(mediaType: string): boolean {
  return mediaType === 'text/html' || mediaType.startsWith('text/html;');
}

function readRawPublicPages(lock: CompositionLock): unknown {
  return lock.publicPages;
}

const FORBIDDEN_OWN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OWN_KEYS.has(key)) return false;
  }
  return true;
}

/**
 * Validate `lock.publicPages` against `lock.artifacts` at startup (and on
 * lock inspection). Returns an error message when inconsistent, or `null` when
 * absent or valid.
 */
export function validateLockPublicPages(lock: CompositionLock): string | null {
  const byRole = new Map<string, ArtifactRecord>(
    lock.artifacts.map((artifact) => [artifact.role, artifact] as const),
  );
  const publicPageArtifacts = lock.artifacts.filter((artifact) =>
    String(artifact.role).startsWith(PUBLIC_PAGE_ROLE_PREFIX),
  );

  const raw = readRawPublicPages(lock);
  if (raw === undefined) {
    if (publicPageArtifacts.length > 0) {
      return `aiapp-core: release lock declares artifact role ${String(publicPageArtifacts[0]!.role)} without lock.publicPages`;
    }
    return null;
  }
  if (!Array.isArray(raw)) {
    return 'aiapp-core: release lock publicPages must be an array';
  }

  const declaredRoles = new Set<string>();
  const seenPaths = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isRecord(item)) {
      return `aiapp-core: release lock publicPages[${i}] must be an object`;
    }
    const pagePath = item['path'];
    const artifactDigest = item['artifactDigest'];
    if (typeof pagePath !== 'string' || !isValidPublicPagePath(pagePath)) {
      return `aiapp-core: release lock publicPages[${i}].path is invalid or reserved: ${String(pagePath)}`;
    }
    if (seenPaths.has(pagePath)) {
      return `aiapp-core: release lock publicPages has duplicate path ${pagePath}`;
    }
    seenPaths.add(pagePath);
    if (typeof artifactDigest !== 'string' || !SHA256_DIGEST_RE.test(artifactDigest)) {
      return `aiapp-core: release lock publicPages[${i}].artifactDigest is invalid for path ${pagePath}`;
    }
    const role = publicPageArtifactRole(pagePath);
    const artifact = byRole.get(role);
    if (artifact === undefined) {
      return `aiapp-core: release lock publicPages path ${pagePath} is missing artifact role ${role}`;
    }
    if (artifact.digest !== artifactDigest) {
      return `aiapp-core: release lock publicPages path ${pagePath} digest ${artifactDigest} does not match artifact ${role} (${artifact.digest})`;
    }
    if (!isHtmlMediaType(artifact.mediaType)) {
      return `aiapp-core: release lock publicPages artifact ${role} must have text/html mediaType, got ${artifact.mediaType}`;
    }
    declaredRoles.add(role);
  }

  for (const artifact of publicPageArtifacts) {
    const role = String(artifact.role);
    if (!declaredRoles.has(role)) {
      return `aiapp-core: release lock declares unmapped artifact role ${role} missing from lock.publicPages`;
    }
  }

  return null;
}

/**
 * Resolve a GET `pathname` against the active release's `lock.publicPages` and
 * cross-check the matching `public-page:<normalized-path>` artifact in
 * `lock.artifacts`.
 *
 * Returns:
 * - `{ status: 'matched', path, role, artifactDigest }` when the path is
 *   explicitly declared in `lock.publicPages` and verified against `lock.artifacts`.
 * - `{ status: 'not-found' }` when the path is reserved, unnormalized, or not
 *   selected in the active release's `lock.publicPages`.
 * - `{ status: 'invalid-lock', reason }` when `lock.publicPages` names this
 *   path but the lock's artifact record is missing, non-HTML, or digest-mismatched.
 */
export function resolvePublicPage(
  lock: CompositionLock,
  pathname: string,
  byRole?: ReadonlyMap<string, ArtifactRecord>,
): PublicPageResolution {
  if (!isValidPublicPagePath(pathname)) {
    return { status: 'not-found' };
  }
  const raw = readRawPublicPages(lock);
  if (!Array.isArray(raw) || raw.length === 0) {
    return { status: 'not-found' };
  }

  let matchedItem: Record<string, unknown> | undefined;
  for (const item of raw) {
    if (isRecord(item) && item['path'] === pathname) {
      matchedItem = item;
      break;
    }
  }
  if (matchedItem === undefined) {
    return { status: 'not-found' };
  }

  const artifactDigest = matchedItem['artifactDigest'];
  if (typeof artifactDigest !== 'string' || !SHA256_DIGEST_RE.test(artifactDigest)) {
    return {
      status: 'invalid-lock',
      reason: `aiapp-core: release lock publicPages entry for ${pathname} has invalid artifactDigest`,
    };
  }

  const role = publicPageArtifactRole(pathname);
  const artifact =
    byRole !== undefined
      ? byRole.get(role)
      : lock.artifacts.find((candidate) => candidate.role === role);
  if (artifact === undefined) {
    return {
      status: 'invalid-lock',
      reason: `aiapp-core: release lock publicPages entry for ${pathname} is missing artifact role ${role}`,
    };
  }
  if (artifact.digest !== artifactDigest) {
    return {
      status: 'invalid-lock',
      reason: `aiapp-core: release lock publicPages entry for ${pathname} digest mismatch (${artifactDigest} !== ${artifact.digest})`,
    };
  }
  if (!isHtmlMediaType(artifact.mediaType)) {
    return {
      status: 'invalid-lock',
      reason: `aiapp-core: release lock artifact ${role} must have text/html mediaType, got ${artifact.mediaType}`,
    };
  }

  return {
    status: 'matched',
    path: pathname,
    role,
    artifactDigest,
  };
}
