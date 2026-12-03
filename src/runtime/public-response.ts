// Internal HTTP response helpers for GET/HEAD parity on public read routes.
//
// Invariants:
// - Public read routes (`/`, `/detail`, `lock.publicPages`, `/sitemap.xml`,
//   `/assets/<hex>.js`) accept strictly `GET` and `HEAD` (never generalized to
//   `POST` or internal/private routes such as `/_aiapp/*`, `/host/*`, `/service/*`).
// - `HEAD` emits the exact same status code, `content-type`, `content-length`,
//   `x-aiapp-release`, `link`, `server-timing`, and error headers (e.g.
//   `retry-after`) as `GET`, while ending with an empty body (`res.end()`),
//   matching Node.js `node:http` and RFC 9110 HEAD semantics.
// - Every response starts from the baseline security headers
//   (`x-content-type-options: nosniff`, `x-frame-options: DENY`,
//   `referrer-policy: no-referrer`), applied once per request before any send
//   helper runs; HTML responses additionally carry the fallback
//   `content-security-policy` unless the response already names one.
import type { ServerResponse } from 'node:http';

const BASELINE_SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
};

/** Pin the baseline security headers on a response before any body is sent. */
export function applyBaselineSecurityHeaders(res: ServerResponse): void {
  for (const [name, value] of Object.entries(BASELINE_SECURITY_HEADERS)) {
    res.setHeader(name, value);
  }
}

const FALLBACK_HTML_CONTENT_SECURITY_POLICY =
  "frame-ancestors 'none'; base-uri 'self'; object-src 'none'";

/** True strictly for HTTP `HEAD`. */
export function isHeadMethod(method: string): boolean {
  return method === 'HEAD';
}

/** True strictly for public read methods (`GET` or `HEAD`). */
export function isPublicReadMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD';
}

/** Build optional public HTML headers (`link`, `server-timing`) without empty entries. */
export function buildPublicHtmlHeaders(
  link: string | null,
  timing: string | null,
): Record<string, string> | undefined {
  if (link === null && timing === null) return undefined;
  const headers: Record<string, string> = {};
  if (link !== null) headers['link'] = link;
  if (timing !== null) headers['server-timing'] = timing;
  return headers;
}

/** Send an empty response with `content-length: 0` (identical for GET and HEAD). */
export function sendEmpty(res: ServerResponse, code: number): void {
  res.statusCode = code;
  res.setHeader('content-length', '0');
  res.end();
}

/**
 * Send a plain-text response (e.g. 410 revoked, 503 catalog unavailable, 500 error).
 * Preserves the exact GET `content-length` and headers on `HEAD` while emitting no body.
 */
export function sendText(
  res: ServerResponse,
  code: number,
  body: string,
  extra?: Record<string, string>,
  headOnly = false,
): void {
  res.statusCode = code;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.setHeader('content-length', String(Buffer.byteLength(body)));
  if (extra !== undefined) {
    for (const [name, value] of Object.entries(extra)) res.setHeader(name, value);
  }
  if (headOnly) {
    res.end();
  } else {
    res.end(body);
  }
}

/**
 * Send a locked static public artifact (HTML page or JS asset).
 * Preserves exact status, `content-type`, `content-length`, `x-aiapp-release`,
 * and any extra headers (`link`, `server-timing`) on `HEAD` with an empty body.
 * HTML responses fall back to `FALLBACK_HTML_CONTENT_SECURITY_POLICY` unless the
 * caller already supplied a `content-security-policy` header.
 */
export function sendPublicBytes(
  res: ServerResponse,
  code: number,
  body: Buffer,
  contentType: string,
  releaseId: string,
  extra?: Record<string, string>,
  headOnly = false,
): void {
  res.statusCode = code;
  res.setHeader('content-type', contentType);
  res.setHeader('content-length', String(body.byteLength));
  res.setHeader('x-aiapp-release', releaseId);
  if (extra !== undefined) {
    for (const [name, value] of Object.entries(extra)) res.setHeader(name, value);
  }
  if (
    contentType.startsWith('text/html') &&
    extra?.['content-security-policy'] === undefined &&
    res.getHeader('content-security-policy') === undefined
  ) {
    res.setHeader('content-security-policy', FALLBACK_HTML_CONTENT_SECURITY_POLICY);
  }
  if (headOnly) {
    res.end();
  } else {
    res.end(body);
  }
}

/**
 * Send a dynamically generated XML document (e.g. `/sitemap.xml`).
 * Preserves exact status, `content-type`, `content-length`, and `x-aiapp-release`
 * on `HEAD` with an empty body.
 */
export function sendPublicXml(
  res: ServerResponse,
  code: number,
  body: string,
  releaseId: string,
  headOnly = false,
): void {
  res.statusCode = code;
  res.setHeader('content-type', 'application/xml; charset=utf-8');
  res.setHeader('content-length', String(Buffer.byteLength(body)));
  res.setHeader('x-aiapp-release', releaseId);
  if (headOnly) {
    res.end();
  } else {
    res.end(body);
  }
}
