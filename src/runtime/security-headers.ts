// Shared response-header constants for the runtime's public response faces
// (src/runtime/public-response.ts dev server, src/runtime/hosted-entry.ts
// hosted face). Pure constants, zero imports, so every consumer keeps a
// node:-free import graph. One definition each: the baseline security posture
// and the fallback CSP are single-source, never re-declared per face.

export const BASELINE_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
});

export const FALLBACK_HTML_CONTENT_SECURITY_POLICY =
  "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; script-src 'self'";
