// Frame-embedding policy for public HTML routes. The optional `startDevServer`
// option can relax `frame-ancestors` from 'none' to an explicit origin
// allowlist on explicitly listed public routes; every other response (and the
// default) keeps the strict deny posture applied by public-response.ts.
//
// Self-contained runtime module: origin and path validation is inline and
// fail-closed, so an invalid policy aborts startup before the server binds.

export interface FrameDenyPolicy {
  readonly kind: 'deny';
}

export interface FrameAllowlistPolicy {
  readonly kind: 'allowlist';
  /** Canonical bare http(s) origins allowed to frame the listed routes. */
  readonly allowedOrigins: readonly string[];
  /** Canonical public route paths that may be framed (never `/host/*`). */
  readonly allowedPaths: readonly string[];
}

export type FrameEmbeddingPolicy = FrameDenyPolicy | FrameAllowlistPolicy;

/** Shared deny singleton: the policy of every server that declares none. */
export const FRAME_EMBEDDING_DENY_POLICY: FrameEmbeddingPolicy = { kind: 'deny' };

const ORIGIN_MAX_LENGTH = 2048;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const WHITESPACE_RE = /\s/;
const PRINTABLE_NON_WS_ASCII_RE = /^[\x21-\x7E]+$/;
const PATH_FORBIDDEN_CHARS_RE = /[?#\\<>"]/;

const FORBIDDEN_OWN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OWN_KEYS.has(key)) return false;
  }
  return true;
}

function policyError(detail: string): Error {
  return new Error(`aiapp-core: frameEmbeddingPolicy: ${detail}`);
}

function listError(label: 'allowedOrigins' | 'allowedPaths', detail: string): Error {
  return new Error(`aiapp-core: frameEmbeddingPolicy.${label}: ${detail}`);
}

function originError(index: number, value: unknown, detail: string): Error {
  return new Error(
    `aiapp-core: frameEmbeddingPolicy.allowedOrigins[${String(index)}]: ${detail} (got ${JSON.stringify(value)})`,
  );
}

function pathError(index: number, value: unknown, detail: string): Error {
  return new Error(
    `aiapp-core: frameEmbeddingPolicy.allowedPaths[${String(index)}]: ${detail} (got ${JSON.stringify(value)})`,
  );
}

/**
 * Validate one allowlist origin as a canonical bare http(s) origin: no
 * wildcard hostname, path, query, fragment, trailing slash, credentials,
 * whitespace, non-canonical default port, or non-canonical case. The final
 * `url.origin !== input` check subsumes every structural escape except the
 * wildcard hostname, which is rejected explicitly.
 */
function parseAllowedOrigin(input: unknown, index: number): string {
  if (typeof input !== 'string' || input.length === 0) {
    throw originError(index, input, 'origin must be a non-empty http(s) origin string');
  }
  if (input.length > ORIGIN_MAX_LENGTH) {
    throw originError(
      index,
      input,
      `origin exceeds the ${String(ORIGIN_MAX_LENGTH)} character limit (length ${String(input.length)})`,
    );
  }
  if (input.trim() !== input || WHITESPACE_RE.test(input) || CONTROL_CHARS_RE.test(input)) {
    throw originError(index, input, 'origin must not contain whitespace or control characters');
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw originError(
      index,
      input,
      'not a valid URL; expected a bare http(s) origin like "https://embed.example.com" or "http://127.0.0.1:8787"',
    );
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw originError(index, input, `scheme must be http or https, got ${JSON.stringify(url.protocol)}`);
  }
  if (url.hostname.includes('*')) {
    throw originError(index, input, 'wildcard hostnames are not allowed; name every origin explicitly');
  }
  if (url.username !== '' || url.password !== '') {
    throw originError(index, input, 'credentials in the URL are not allowed (strip the user:password@ userinfo)');
  }
  if (url.origin !== input) {
    throw originError(
      index,
      input,
      'origin must be canonical: a bare http(s) origin without path, query, fragment, trailing slash, or non-canonical port or case',
    );
  }
  return input;
}

/**
 * Validate one allowlist path as a canonical public route: starts with `/`,
 * printable non-whitespace ASCII without `?#\<>"`, no trailing slash, no
 * empty or `.`/`..` segments, and never the `/host` namespace (the frameable
 * surface is public HTML routes only; `/host/*` dispatch is never one).
 */
function parseAllowedPath(input: unknown, index: number): string {
  if (typeof input !== 'string' || input.length === 0) {
    throw pathError(index, input, 'path must be a non-empty string');
  }
  if (!PRINTABLE_NON_WS_ASCII_RE.test(input)) {
    throw pathError(index, input, 'path must be printable non-whitespace ASCII');
  }
  if (!input.startsWith('/')) {
    throw pathError(index, input, 'path must start with "/"');
  }
  if (PATH_FORBIDDEN_CHARS_RE.test(input)) {
    throw pathError(index, input, 'path must not contain ?, #, backslash, <, >, or "');
  }
  if (input.length > 1 && input.endsWith('/')) {
    throw pathError(index, input, 'path must not end with "/"');
  }
  if (input === '/host' || input.startsWith('/host/')) {
    throw pathError(index, input, 'paths under the /host namespace are never frameable public routes');
  }
  if (input === '/') return input;
  const segments = input.slice(1).split('/');
  for (const segment of segments) {
    if (segment.length === 0) {
      throw pathError(index, input, 'path must not contain empty segments ("//")');
    }
    if (segment === '.' || segment === '..') {
      throw pathError(index, input, 'path must not contain "." or ".." segments');
    }
  }
  return input;
}

function parseStringList(
  raw: unknown,
  label: 'allowedOrigins' | 'allowedPaths',
  minDetail: string,
  parseEntry: (input: unknown, index: number) => string,
  duplicateLabel: string,
): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw listError(label, minDetail);
  }
  const parsed = raw.map((entry, index) => parseEntry(entry, index));
  const seen = new Set<string>();
  for (const value of parsed) {
    if (seen.has(value)) {
      throw listError(label, `duplicate ${duplicateLabel} ${value}`);
    }
    seen.add(value);
  }
  return parsed;
}

/**
 * Parse the `frameEmbeddingPolicy` startup option into a validated
 * `FrameEmbeddingPolicy`. Absent input means the deny policy. Any malformed
 * shape, unknown `kind`, non-canonical origin, non-canonical path, or
 * `/host` path throws (fail closed) before the server binds.
 */
export function parseFrameEmbeddingPolicy(input: unknown): FrameEmbeddingPolicy {
  if (input === undefined) return FRAME_EMBEDDING_DENY_POLICY;
  if (!isRecord(input)) {
    throw policyError('must be an object with kind "deny" or "allowlist"');
  }
  if (input['kind'] === 'deny') return FRAME_EMBEDDING_DENY_POLICY;
  if (input['kind'] !== 'allowlist') {
    throw policyError(`unknown kind ${JSON.stringify(input['kind'])}; expected "deny" or "allowlist"`);
  }
  const allowedOrigins = parseStringList(
    input['allowedOrigins'],
    'allowedOrigins',
    'must be a non-empty array of canonical bare http(s) origins',
    parseAllowedOrigin,
    'origin',
  );
  const allowedPaths = parseStringList(
    input['allowedPaths'],
    'allowedPaths',
    'must be a non-empty array of canonical public route paths',
    parseAllowedPath,
    'path',
  );
  const policy: FrameEmbeddingPolicy = {
    kind: 'allowlist',
    allowedOrigins: Object.freeze(allowedOrigins),
    allowedPaths: Object.freeze(allowedPaths),
  };
  return Object.freeze(policy);
}

/**
 * The `content-security-policy` value for a public HTML route under `policy`:
 * `frame-ancestors <origins>; base-uri 'self'; object-src 'none'; script-src 'self'`
 * when the policy is an allowlist and `pathname` is listed, otherwise null (the
 * response keeps the deny posture). Origins are validated canonical bare
 * origins, so the joined value is header-safe. `script-src 'self'` matches the
 * assembled artifact surface (root-relative self-hosted assets only) and never
 * widens it.
 */
export function frameAncestorsCsp(policy: FrameEmbeddingPolicy, pathname: string): string | null {
  if (policy.kind !== 'allowlist') return null;
  if (!policy.allowedPaths.includes(pathname)) return null;
  return `frame-ancestors ${policy.allowedOrigins.join(' ')}; base-uri 'self'; object-src 'none'; script-src 'self'`;
}
