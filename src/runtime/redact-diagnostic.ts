const MAX_DIAGNOSTIC_CHARS = 256;

const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi,
  /\b(?:sk|pk|rk)-(?:ant-)?[A-Za-z0-9_-]{6,}/g,
  /\b(?:ghp|gho|ghs|ghu|github_pat|whsec)_[A-Za-z0-9_-]{8,}/g,
  /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@"']+:[^/\s@"']+@/gi,
];
const UNIX_PATH_RE = /(?:\/[A-Za-z0-9._-]+){2,}/g;
const WIN_PATH_RE = /[A-Za-z]:\\[^\s'"]+/g;
const CONTROL_OR_BIDI_RE = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g;

export function redactDiagnosticMessage(raw: string): string {
  let text = raw;
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, '[redacted]');
  text = text.replace(UNIX_PATH_RE, '<redacted-path>').replace(WIN_PATH_RE, '<redacted-path>');
  text = text.replace(CONTROL_OR_BIDI_RE, ' ').trim();
  return text.length > MAX_DIAGNOSTIC_CHARS ? `${text.slice(0, MAX_DIAGNOSTIC_CHARS)}...` : text;
}
