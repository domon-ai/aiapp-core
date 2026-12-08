/**
 * hosts/tauri thin-desktop shell contract: switching the webview between
 * app profiles by exact URL.
 *
 * A switch target is the exact-key pair { url, appProfile }. The URL must be
 * canonical byte-for-byte (WHATWG parse must not move a single character):
 * absolute http(s), no credentials, no query, no fragment; `http` is a
 * loopback-only scheme (`127.0.0.1` or `localhost`), every other host is
 * RFC 1123 https without wildcards; non-root paths carry no dot segments,
 * no percent-encoding and no trailing slash. Any drift — leading whitespace,
 * default-port spelling, redundant escapes — is refused by name instead of
 * being silently normalized, because the shell navigates the exact bytes the
 * control plane pinned. `appProfile` follows the kernel id grammar.
 */
import { ContractError } from '../../../src/contracts/errors.js';
import {
  ID_PATTERN,
  expectKnownFields,
  expectObject,
  expectPattern,
  fmt,
} from '../../../src/contracts/validate.js';

export const TAURI_APP_SWITCH_FIELDS = ['url', 'appProfile'] as const;

export interface TauriAppSwitchTarget {
  readonly url: string;
  readonly appProfile: string;
}

const HTTPS_HOST_PATTERN =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost']);

function refuse(reason: string, message: string): never {
  throw new ContractError(`tauri app switch (${reason}): ${message}`);
}

function parseSwitchUrl(value: unknown, where: string): string {
  if (typeof value !== 'string') {
    refuse('malformed-url', `${where}: expected a string URL, got ${fmt(value)}`);
  }
  if (value.length === 0 || Buffer.byteLength(value, 'utf8') > 2048) {
    refuse('malformed-url', `${where}: expected a non-empty URL (<= 2048 bytes), got length ${String(Buffer.byteLength(value, 'utf8'))}`);
  }
  if (/[\s\x00-\x1f\x7f\\]/.test(value)) {
    refuse('url-not-canonical', `${where}: URL must not contain whitespace, control characters, or backslashes`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    refuse('malformed-url', `${where}: not an absolute URL (got ${JSON.stringify(value)})`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    refuse('url-scheme', `${where}: scheme must be "http:" or "https:", got ${JSON.stringify(parsed.protocol)}`);
  }
  if (parsed.protocol === 'http:') {
    if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
      refuse('url-host', `${where}: http is loopback-only, got hostname ${JSON.stringify(parsed.hostname)}`);
    }
  } else {
    if (!HTTPS_HOST_PATTERN.test(parsed.hostname)) {
      refuse(
        'url-host',
        `${where}: https hostname must be lowercase RFC 1123 with at least two labels and no wildcard, got ${JSON.stringify(parsed.hostname)}`,
      );
    }
    const lastLabel = parsed.hostname.split('.').pop() ?? '';
    if (!/[a-z]/.test(lastLabel)) {
      refuse(
        'url-host',
        `${where}: https target must be a named host, not an all-numeric address (got ${JSON.stringify(parsed.hostname)})`,
      );
    }
  }
  if (parsed.username !== '' || parsed.password !== '') {
    refuse('url-credentials', `${where}: URL must not carry credentials`);
  }
  if (parsed.port === '0') {
    refuse('url-port', `${where}: URL must not specify port 0`);
  }
  if (parsed.search !== '') {
    refuse('url-query', `${where}: URL must not carry a query string (got ${JSON.stringify(parsed.search)})`);
  }
  if (parsed.hash !== '') {
    refuse('url-fragment', `${where}: URL must not carry a fragment (got ${JSON.stringify(parsed.hash)})`);
  }
  const pathname = parsed.pathname;
  if (pathname !== '/') {
    if (pathname.endsWith('/')) {
      refuse('url-path', `${where}: non-root path must not end with "/" (got ${JSON.stringify(pathname)})`);
    }
    for (const segment of pathname.slice(1).split('/')) {
      if (segment.length === 0) {
        refuse('url-path', `${where}: path must not contain empty segments (got ${JSON.stringify(pathname)})`);
      }
      if (segment.includes('%')) {
        refuse('url-path', `${where}: path must not carry percent-encoding (got ${JSON.stringify(pathname)})`);
      }
    }
  }
  const canonical = pathname === '/' ? parsed.origin : `${parsed.origin}${pathname}`;
  if (canonical !== value) {
    refuse(
      'url-not-canonical',
      `${where}: URL is not in canonical form (got ${JSON.stringify(value)}, canonical ${JSON.stringify(canonical)})`,
    );
  }
  return value;
}

export function parseTauriAppSwitchTarget(input: unknown, where = 'tauriAppSwitch'): TauriAppSwitchTarget {
  const obj = expectObject(input, where);
  expectKnownFields(obj, where, [...TAURI_APP_SWITCH_FIELDS]);
  const missing = TAURI_APP_SWITCH_FIELDS.filter((key) => !Object.hasOwn(obj, key));
  if (missing.length > 0) {
    throw new ContractError(
      `${where}: ${missing.map((key) => `missing field ${JSON.stringify(key)}`).join(', ')} ` +
        `(required fields: ${TAURI_APP_SWITCH_FIELDS.join(', ')})`,
    );
  }
  const url = parseSwitchUrl(obj['url'], `${where}.url`);
  const appProfile = expectPattern(
    obj['appProfile'],
    `${where}.appProfile`,
    ID_PATTERN,
    'an app profile id matching /^[a-z][a-z0-9-]*$/',
  );
  return { url, appProfile };
}
