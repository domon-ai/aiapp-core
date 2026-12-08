/**
 * Custom-hostname capability contract: RFC 1123 hostname grammar, DNS TXT
 * ownership tokens, the explicit `pending_dns -> active -> revoked` status
 * table, admission conflict gates, and resolved-address (SSRF) segment
 * classification.
 *
 * Grammar (`parseCustomHostname`) returns the canonical lowercase form and
 * never repairs: control characters, whitespace, underscores, empty labels,
 * trailing dots, over-long labels/hostnames, all-numeric last labels and
 * non-ASCII input are refused. Wildcards are pinned to a single lone `*`
 * label in the leftmost position spanning at least three labels. IDN input
 * must arrive as punycode (`xn--`) ACE labels that decode per RFC 3492 into
 * at least one non-ASCII, non-control code point; a decode landing entirely
 * in ASCII is not a valid ACE and is refused.
 *
 * Ownership tokens are the deterministic domain-separated derivation
 * `sha256("aiapp-hostname-ownership" NUL hostname NUL appId)` rendered as
 * `aiapp-ownership-verify=<64 hex>`; verification is an exact string match
 * over TXT records supplied by an injected `DnsTxtReader` (fail-closed on
 * reader failure). Replay across bindings is impossible because verification
 * recomputes the expected token per (hostname, appId).
 *
 * The status table admits exactly `pending_dns -> active`,
 * `pending_dns -> revoked` and `active -> revoked`; every other pair,
 * including same-state pairs, throws `IllegalHostnameTransitionError`.
 * Revocation is therefore terminal for a record — re-entry is a fresh
 * registration.
 *
 * Resolved-address classification pins the P33 segment discipline
 * (loopback / private / link-local / mapped v4) and converges the named
 * residual segments: ::/96 IPv4-compatible, NAT64 64:ff9b::/96 (tail
 * reclassified), CGNAT 100.64/10, TEST-NET-1/2/3, 240/4 + broadcast,
 * 0.0.0.0/8, multicast, ULA, documentation 2001:db8::/32, and the deprecated
 * transition ranges 6to4 2002::/16 and Teredo 2001:0::/32 blocked wholesale.
 * 6to4/Teredo embedded-v4 unwrapping is deliberately not performed; the
 * whole range is refused (conservative, disclosed in SPEC). The parity wave
 * adds the named residual segments 198.18.0.0/15 (RFC 2544 benchmarking),
 * 192.0.0.0/24 (IETF protocol assignments) and 100::/64 (RFC 6666
 * discard-only) and pins multicast (v4 224.0.0.0/4, v6 ff00::/8) with
 * identical policy semantics across families: mapped-v4 and NAT64 tails
 * reclassify through the IPv4 table, so an embedded segment inherits exactly
 * its native policy.
 */
import { ContractError } from './errors.js';
import { sha256Hex } from './hash.js';
import { ID_PATTERN, expectPattern, fmt } from './validate.js';

const CUSTOM_HOSTNAME_MAX_TOTAL = 253;
const CUSTOM_HOSTNAME_MAX_LABEL = 63;
const CUSTOM_HOSTNAME_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const MIN_CUSTOM_HOSTNAME_LABELS = 2;
export const RESERVED_CUSTOM_HOSTNAME_SUFFIXES: readonly string[] = [
  'localhost',
  'local',
  'internal',
  'invalid',
  'test',
  'example',
  'example.com',
  'example.net',
  'example.org',
  'in-addr.arpa',
  'ip6.arpa',
];

const HOSTNAME_TOKEN_DOMAIN = 'aiapp-hostname-ownership';
export const HOSTNAME_TOKEN_PREFIX = 'aiapp-ownership-verify=';
const OWNERSHIP_TXT_LABEL = '_aiapp-ownership';

export const APP_ID_PATTERN = ID_PATTERN;
const APP_ID_DESCRIPTION =
  'an app id matching /^[a-z][a-z0-9-]*$/ (lowercase ASCII letter first, then lowercase letters, digits or hyphens)';

export type CustomHostnameStatus = 'pending_dns' | 'active' | 'revoked';

export const HOSTNAME_STATUS_TRANSITIONS: Readonly<
  Record<CustomHostnameStatus, readonly CustomHostnameStatus[]>
> = {
  pending_dns: ['active', 'revoked'],
  active: ['revoked'],
  revoked: [],
};

export type ResolvedAddressClass =
  | 'unspecified'
  | 'loopback'
  | 'private'
  | 'link-local'
  | 'cgnat'
  | 'test-net'
  | 'benchmarking'
  | 'ietf-protocol'
  | 'discard'
  | 'reserved'
  | 'broadcast'
  | 'multicast'
  | 'documentation'
  | 'ipv4-compatible'
  | 'nat64'
  | 'teredo'
  | '6to4'
  | 'public';

export class ReservedHostnameError extends ContractError {
  readonly httpStatus = 403 as const;
  readonly code = 'reserved-hostname' as const;

  constructor(message: string) {
    super(message);
    this.name = 'ReservedHostnameError';
  }
}

export class IllegalHostnameTransitionError extends ContractError {
  readonly httpStatus = 409 as const;
  readonly code = 'illegal-transition' as const;

  constructor(
    readonly from: CustomHostnameStatus,
    readonly to: CustomHostnameStatus,
    message?: string,
  ) {
    super(
      message ??
        `illegal hostname status transition ${from} -> ${to} (allowed: ${
          HOSTNAME_STATUS_TRANSITIONS[from].join(', ') || 'none — terminal state'
        })`,
    );
    this.name = 'IllegalHostnameTransitionError';
  }
}

export class ForbiddenResolvedAddressError extends ContractError {
  readonly httpStatus = 403 as const;
  readonly code = 'forbidden-resolved-address' as const;

  constructor(
    readonly addressClass: ResolvedAddressClass,
    message: string,
  ) {
    super(message);
    this.name = 'ForbiddenResolvedAddressError';
  }
}

/**
 * Canonical lowercase RFC 1123 hostname (or a leftmost-lone-`*` wildcard
 * form). Refusal order is pinned: string type, emptiness, control chars /
 * whitespace, non-ASCII (must use `xn--` ACE), total length, empty labels,
 * wildcard placement, per-label grammar, `xn--` punycode decode, numeric
 * last label.
 */
export function parseCustomHostname(raw: unknown, where = 'customHostname'): string {
  if (typeof raw !== 'string') {
    throw new ContractError(`${where}: expected a string hostname, got ${fmt(raw)}`);
  }
  if (raw.length === 0) {
    throw new ContractError(`${where}: expected a non-empty hostname, got ""`);
  }
  const hostname = raw.toLowerCase();
  if (/[\x00-\x1f\x7f\s]/.test(hostname)) {
    throw new ContractError(
      `${where}: hostname must not contain control characters or whitespace (got ${JSON.stringify(raw)})`,
    );
  }
  if (/[^\x00-\x7f]/.test(hostname)) {
    throw new ContractError(
      `${where}: hostname must be ASCII; internationalized names must arrive punycode-encoded (xn-- ACE form), got ${JSON.stringify(raw)}`,
    );
  }
  if (hostname.length > CUSTOM_HOSTNAME_MAX_TOTAL) {
    throw new ContractError(
      `${where}: hostname must be at most ${CUSTOM_HOSTNAME_MAX_TOTAL} characters (got ${hostname.length})`,
    );
  }
  const labels = hostname.split('.');
  for (const label of labels) {
    if (label.length === 0) {
      throw new ContractError(
        `${where}: hostname must not contain empty labels (leading, trailing or doubled dot; got ${JSON.stringify(raw)})`,
      );
    }
  }
  const wildcardHead = labels[0] === '*';
  for (const [index, label] of labels.entries()) {
    if (!label.includes('*')) continue;
    if (label !== '*' || index !== 0) {
      throw new ContractError(
        `${where}: wildcard label must be a lone "*" in the leftmost position (got ${JSON.stringify(label)} in ${JSON.stringify(raw)})`,
      );
    }
  }
  if (wildcardHead && labels.length < 3) {
    throw new ContractError(
      `${where}: wildcard hostname must span at least 3 labels (got ${labels.length} in ${JSON.stringify(raw)})`,
    );
  }
  for (const [index, label] of labels.entries()) {
    if (wildcardHead && index === 0) continue;
    if (label.length > CUSTOM_HOSTNAME_MAX_LABEL) {
      throw new ContractError(
        `${where}: label ${JSON.stringify(label)} must be at most ${CUSTOM_HOSTNAME_MAX_LABEL} characters (got ${label.length})`,
      );
    }
    if (label.startsWith('xn--')) {
      validatePunycodeLabel(label, where, raw);
      continue;
    }
    if (!CUSTOM_HOSTNAME_LABEL_PATTERN.test(label)) {
      throw new ContractError(
        `${where}: hostname label ${JSON.stringify(label)} must match RFC 1123 (lowercase letters, digits, inner hyphens; no leading/trailing hyphen) in ${JSON.stringify(raw)}`,
      );
    }
  }
  const lastLabel = labels[labels.length - 1]!;
  if (/^[0-9]+$/.test(lastLabel)) {
    throw new ContractError(
      `${where}: last label must not be all-numeric — IP-literal forms like ${JSON.stringify(raw)} are addresses, not routable DNS hostnames`,
    );
  }
  return hostname;
}

function validatePunycodeLabel(label: string, where: string, raw: string): void {
  const rest = label.slice(4);
  if (rest.length === 0) {
    throw new ContractError(
      `${where}: punycode label ${JSON.stringify(label)} carries no encoded payload (got ${JSON.stringify(raw)})`,
    );
  }
  if (!/^[a-z0-9-]*$/.test(rest)) {
    throw new ContractError(
      `${where}: punycode label ${JSON.stringify(label)} must use only RFC 3492 digits and basic characters (got ${JSON.stringify(raw)})`,
    );
  }
  const decoded = decodePunycode(rest);
  if (decoded === undefined || decoded.length === 0) {
    throw new ContractError(
      `${where}: punycode label ${JSON.stringify(label)} is not valid RFC 3492 (got ${JSON.stringify(raw)})`,
    );
  }
  for (const cp of decoded) {
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) {
      throw new ContractError(
        `${where}: punycode label ${JSON.stringify(label)} decodes to a control code point (got ${JSON.stringify(raw)})`,
      );
    }
  }
  if (decoded.every((cp) => cp < 0x80)) {
    throw new ContractError(
      `${where}: punycode label ${JSON.stringify(label)} decodes to pure ASCII and is not a valid ACE form (got ${JSON.stringify(raw)})`,
    );
  }
}

/**
 * RFC 3492 decoder returning code points, or `undefined` for any structural
 * fault: non-digit characters, overflow, out-of-range or surrogate code
 * points.
 */
function decodePunycode(input: string): number[] | undefined {
  const output: number[] = [];
  const delim = input.lastIndexOf('-');
  if (delim > 0) {
    for (let k = 0; k < delim; k += 1) {
      const c = input.charCodeAt(k);
      if (c >= 0x80) return undefined;
      output.push(c);
    }
  }
  let n = 128;
  let i = 0;
  let bias = 72;
  let pos = delim >= 0 ? delim + 1 : 0;
  while (pos < input.length) {
    const oldi = i;
    let w = 1;
    for (let k = 36; ; k += 36) {
      if (pos >= input.length) return undefined;
      const c = input[pos]!;
      pos += 1;
      let digit: number;
      if (c >= 'a' && c <= 'z') digit = c.charCodeAt(0) - 97;
      else if (c >= '0' && c <= '9') digit = c.charCodeAt(0) - 48 + 26;
      else return undefined;
      i += digit * w;
      if (!Number.isSafeInteger(i)) return undefined;
      const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias;
      if (digit < t) break;
      w *= 36 - t;
      if (!Number.isSafeInteger(w)) return undefined;
    }
    const outLen = output.length;
    bias = adaptBias(i - oldi, outLen + 1, oldi === 0);
    n += Math.floor(i / (outLen + 1));
    i %= outLen + 1;
    if (!Number.isSafeInteger(n) || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return undefined;
    output.splice(i, 0, n);
    i += 1;
  }
  return output;
}

function adaptBias(delta: number, numPoints: number, first: boolean): number {
  delta = first ? Math.floor(delta / 700) : Math.floor(delta / 2);
  delta += Math.floor(delta / numPoints);
  let k = 0;
  while (delta > Math.floor((35 * 26) / 2)) {
    delta = Math.floor(delta / 35);
    k += 36;
  }
  return k + Math.floor((36 * delta) / (delta + 38));
}

/**
 * Admission gate: grammar plus the reserved/system suffix list plus the
 * two-label minimum. A single-label name and anything on (or under) a
 * reserved suffix throws `ReservedHostnameError`.
 */
export function assertCustomHostnameAdmissible(raw: unknown, where = 'customHostname'): string {
  const hostname = parseCustomHostname(raw, where);
  const bare = hostname.startsWith('*.') ? hostname.slice(2) : hostname;
  if (!bare.includes('.')) {
    throw new ReservedHostnameError(
      `${where}: single-label hostname ${JSON.stringify(bare)} is reserved — a custom domain needs at least ${MIN_CUSTOM_HOSTNAME_LABELS} labels`,
    );
  }
  for (const suffix of RESERVED_CUSTOM_HOSTNAME_SUFFIXES) {
    if (bare === suffix || bare.endsWith(`.${suffix}`)) {
      throw new ReservedHostnameError(
        `${where}: ${JSON.stringify(hostname)} is reserved or system-owned (suffix "${suffix}") and cannot be claimed as a custom hostname`,
      );
    }
  }
  return hostname;
}

export function transitionCustomHostnameStatus(
  from: CustomHostnameStatus,
  to: CustomHostnameStatus,
  where = 'customHostname.status',
): CustomHostnameStatus {
  const allowed = HOSTNAME_STATUS_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw new IllegalHostnameTransitionError(
      from,
      to,
      `${where}: illegal transition ${from} -> ${to} (allowed: ${
        allowed.join(', ') || 'none — terminal state'
      })`,
    );
  }
  return to;
}

export function parseAppId(raw: unknown, where = 'customHostname.appId'): string {
  return expectPattern(raw, where, APP_ID_PATTERN, APP_ID_DESCRIPTION);
}

/**
 * Deterministic ownership token binding the canonical hostname to the app:
 * `aiapp-ownership-verify=` + full sha256 hex of the domain-separated input.
 * Identical (hostname, appId) pairs always yield identical tokens; case
 * differences in the hostname do not (canonical form binds).
 */
export function deriveHostnameOwnershipToken(rawHostname: unknown, rawAppId: unknown): string {
  const hostname = parseCustomHostname(rawHostname);
  const appId = parseAppId(rawAppId);
  return `${HOSTNAME_TOKEN_PREFIX}${sha256Hex(`${HOSTNAME_TOKEN_DOMAIN}\u0000${hostname}\u0000${appId}`)}`;
}

export function ownershipTxtName(rawHostname: unknown): string {
  const hostname = parseCustomHostname(rawHostname);
  return `${OWNERSHIP_TXT_LABEL}.${hostname}`;
}

export interface DnsTxtReader {
  readonly readTxtRecords: (name: string) => Promise<readonly string[]>;
}

export type DnsOwnershipReason = 'match' | 'no-txt-records' | 'token-not-found' | 'reader-unavailable';

export interface DnsOwnershipResult {
  readonly verified: boolean;
  readonly reason: DnsOwnershipReason;
  readonly expectedTxtName: string;
  readonly expectedTxtValue: string;
}

/**
 * Exact string match over injected TXT records — no trimming, no case
 * folding, no substring acceptance. A non-string record is a structural
 * fault (ContractError), never a silent mismatch.
 */
export function matchOwnershipChallenge(expectedValue: string, records: unknown): boolean {
  if (!Array.isArray(records)) {
    throw new ContractError(`matchOwnershipChallenge: expected an array of TXT record strings, got ${fmt(records)}`);
  }
  for (const record of records) {
    if (typeof record !== 'string') {
      throw new ContractError(`matchOwnershipChallenge: expected a string TXT record, got ${fmt(record)}`);
    }
    if (record === expectedValue) return true;
  }
  return false;
}

/**
 * Ownership verification over the injected reader (P33② precedent). Reader
 * failure is fail-closed: the result records `reader-unavailable` instead of
 * throwing, so verification can never be converted into an accidental pass.
 */
export async function verifyDnsOwnership(input: {
  hostname: unknown;
  appId: unknown;
  reader: DnsTxtReader;
}): Promise<DnsOwnershipResult> {
  const hostname = parseCustomHostname(input.hostname);
  const appId = parseAppId(input.appId);
  if (typeof input.reader?.readTxtRecords !== 'function') {
    throw new ContractError('verifyDnsOwnership.reader: expected a DnsTxtReader with readTxtRecords');
  }
  const expectedTxtName = ownershipTxtName(hostname);
  const expectedTxtValue = deriveHostnameOwnershipToken(hostname, appId);
  let records: readonly string[];
  try {
    records = await input.reader.readTxtRecords(expectedTxtName);
  } catch {
    return { verified: false, reason: 'reader-unavailable', expectedTxtName, expectedTxtValue };
  }
  const matched = matchOwnershipChallenge(expectedTxtValue, records);
  const reason: DnsOwnershipReason = matched
    ? 'match'
    : records.length === 0
      ? 'no-txt-records'
      : 'token-not-found';
  return { verified: matched, reason, expectedTxtName, expectedTxtValue };
}

function parseIPv4Groups(s: string): [number, number, number, number] | undefined {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!match) return undefined;
  const octets: number[] = [];
  for (const group of match.slice(1)) {
    if (group.length > 1 && group.startsWith('0')) return undefined;
    const value = Number(group);
    if (value > 255) return undefined;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function classifyIPv4(octets: readonly number[]): ResolvedAddressClass {
  const [a, b, c, d] = octets as [number, number, number, number];
  if (a === 0) return 'unspecified';
  if (a === 127) return 'loopback';
  if (a === 10) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 169 && b === 254) return 'link-local';
  if (a === 100 && b >= 64 && b <= 127) return 'cgnat';
  if ((a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) {
    return 'test-net';
  }
  if (a === 192 && b === 0 && c === 0) return 'ietf-protocol';
  if (a === 198 && (b === 18 || b === 19)) return 'benchmarking';
  if (a === 255 && b === 255 && c === 255 && d === 255) return 'broadcast';
  if (a >= 240) return 'reserved';
  if (a >= 224) return 'multicast';
  return 'public';
}

function classifyIPv6(groups: readonly number[]): ResolvedAddressClass {
  const g0 = groups[0]!;
  const g1 = groups[1]!;
  const g2 = groups[2]!;
  const g3 = groups[3]!;
  const g4 = groups[4]!;
  const g5 = groups[5]!;
  const g6 = groups[6]!;
  const g7 = groups[7]!;
  const tailV4: [number, number, number, number] = [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff];
  if (groups.every((g) => g === 0)) return 'unspecified';
  if (groups.every((g, idx) => idx === 7 && g === 1 || idx !== 7 && g === 0)) return 'loopback';
  if (g5 === 0xffff && g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0) return classifyIPv4(tailV4);
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return 'ipv4-compatible';
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return classifyIPv4(tailV4);
  }
  if (g0 === 0x2001 && g1 === 0x0000) return 'teredo';
  if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0x0000) return 'benchmarking';
  if (g0 === 0x2001 && (g1 & 0xfe00) === 0x0000) return 'ietf-protocol';
  if (g0 === 0x2001 && g1 === 0x0db8) return 'documentation';
  if (g0 === 0x3fff && (g1 & 0xf000) === 0x0000) return 'documentation';
  if (g0 === 0x2002) return '6to4';
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return 'discard';
  if ((g0 & 0xfe00) === 0xfc00) return 'private';
  if ((g0 & 0xffc0) === 0xfe80) return 'link-local';
  if ((g0 & 0xff00) === 0xff00) return 'multicast';
  if ((g0 & 0xe000) === 0x2000) return 'public';
  return 'reserved';
}

function parseIPv6Groups(s: string): number[] | undefined {
  if (!s.includes(':')) return undefined;
  const parts = s.split('::');
  if (parts.length > 2) return undefined;
  const compressed = parts.length === 2;
  const head = parts[0]!;
  const tail = compressed ? parts[1]! : '';
  const headGroups = head.length === 0 ? [] : head.split(':');
  const tailGroups = tail.length === 0 ? [] : tail.split(':');
  let dotted: string | undefined;
  const lastTail = tailGroups[tailGroups.length - 1];
  if (lastTail !== undefined && lastTail.includes('.')) {
    dotted = tailGroups.pop() as string;
  } else if (!compressed && headGroups.length > 0) {
    const lastHead = headGroups[headGroups.length - 1]!;
    if (lastHead.includes('.')) {
      dotted = headGroups.pop() as string;
    }
  }
  const groups: number[] = [];
  for (const group of [...headGroups, ...tailGroups]) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined;
    groups.push(parseInt(group, 16));
  }
  if (dotted !== undefined) {
    const v4 = parseIPv4Groups(dotted);
    if (!v4) return undefined;
    groups.push(((v4[0]! & 0xff) << 8) | (v4[1]! & 0xff), ((v4[2]! & 0xff) << 8) | (v4[3]! & 0xff));
  }
  if (groups.length > 8) return undefined;
  if (compressed) {
    if (groups.length >= 8) return undefined;
    groups.splice(headGroups.length, 0, ...new Array(8 - groups.length).fill(0));
  } else if (groups.length !== 8) {
    return undefined;
  }
  return groups;
}

/**
 * Classify an already-resolved IP literal. Input must be a strict address
 * literal (no zone-id, no leading-zero v4 octets, no whitespace); anything
 * else throws. The named classes are the refusal vocabulary — only
 * `'public'` passes the routing gate.
 */
export function classifyResolvedAddress(raw: unknown, where = 'resolvedAddress'): ResolvedAddressClass {
  if (typeof raw !== 'string') {
    throw new ContractError(`${where}: expected an IP literal string, got ${fmt(raw)}`);
  }
  if (raw.length === 0 || /[\x00-\x1f\x7f\s]/.test(raw) || raw.includes('%')) {
    throw new ContractError(`${where}: expected a valid IPv4/IPv6 literal, got ${JSON.stringify(raw)}`);
  }
  const s = raw.toLowerCase();
  const v4 = parseIPv4Groups(s);
  if (v4) return classifyIPv4(v4);
  const v6 = parseIPv6Groups(s);
  if (v6) return classifyIPv6(v6);
  throw new ContractError(`${where}: expected a valid IPv4/IPv6 literal, got ${JSON.stringify(raw)}`);
}

/**
 * Fail-closed routing gate: malformed input is forbidden (not an address at
 * all), and only the `'public'` segment class may leave the host.
 */
export function isForbiddenResolvedAddress(raw: unknown): boolean {
  try {
    return classifyResolvedAddress(raw, 'resolvedAddress') !== 'public';
  } catch {
    return true;
  }
}

export function assertPublicResolvedAddress(raw: unknown, where = 'resolvedAddress'): ResolvedAddressClass {
  const addressClass = classifyResolvedAddress(raw, where);
  if (addressClass !== 'public') {
    throw new ForbiddenResolvedAddressError(
      addressClass,
      `${where}: resolved address ${JSON.stringify(raw)} is ${addressClass} — SSRF gate refuses non-public segments`,
    );
  }
  return addressClass;
}
