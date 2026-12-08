/**
 * Fail-closed semver-like version range negotiation.
 *
 * A declared range is either parsed under one strict grammar or refused with
 * the reason named — wildcards, unknown operators, leading zeros, out-of-bound
 * numerics, and OR alternatives are never leniently accepted. Negotiation over
 * declared ranges either finds a version intersection or throws naming every
 * declared range: there is no nearest-match fallback and no silent winner.
 *
 * Semantics are deterministic and uniform (no npm 0.x special cases):
 * - `^X.Y.Z` means `>=X.Y.Z <(X+1).0.0`
 * - `~X.Y.Z` means `>=X.Y.Z <X.(Y+1).0`
 * - prerelease ordering is the semver total order (release > prerelease;
 *   numeric identifiers compare numerically, alphanumeric lexically, and
 *   numeric < alphanumeric)
 */
import { ContractError } from './errors.js';
import { fmt } from './validate.js';

export type VersionRangeSpec = string & { readonly __brand: 'VersionRangeSpec' };

const MAX_VERSION_COMPONENT = 2_147_483_647;
const MAX_COMPARATORS = 16;
const MAX_RANGE_LENGTH = 256;
const MAX_VERSION_LENGTH = 256;

const COMPONENT_RE = /^(0|[1-9][0-9]*)$/;
const NUMERIC_RE = /^[0-9]+$/;
const PRERELEASE_ID_RE = /^[0-9A-Za-z-]+$/;
const COMPARATOR_RE = /^(>=|<=|>|<|=|\^|~)?([0-9]+(?:\.[0-9]+){2})(-[0-9A-Za-z.-]+)?$/;

interface ParsedVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
}

type ComparatorOp = '>=' | '<=' | '>' | '<' | '=' | '^' | '~' | '';

interface Comparator {
  readonly op: ComparatorOp;
  readonly version: ParsedVersion;
}

interface Bound {
  readonly version: ParsedVersion;
  readonly inclusive: boolean;
}

interface RangeBounds {
  readonly lower: Bound | undefined;
  readonly upper: Bound | undefined;
}

class VersionSyntaxError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

function parseVersionComponent(raw: string): number {
  if (!COMPONENT_RE.test(raw)) {
    throw new VersionSyntaxError(
      `version component ${JSON.stringify(raw)} has a leading zero (expected a decimal component without leading zeros)`,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > MAX_VERSION_COMPONENT) {
    throw new VersionSyntaxError(
      `version component ${JSON.stringify(raw)} exceeds the numeric bound ${String(MAX_VERSION_COMPONENT)}`,
    );
  }
  return value;
}

function parsePrerelease(raw: string): (number | string)[] {
  const identifiers = raw.split('.');
  const parsed: (number | string)[] = [];
  for (const identifier of identifiers) {
    if (identifier.length === 0 || !PRERELEASE_ID_RE.test(identifier)) {
      throw new VersionSyntaxError(
        `prerelease identifier ${JSON.stringify(identifier)} is malformed (expected [0-9A-Za-z-] identifiers separated by ".")`,
      );
    }
    if (NUMERIC_RE.test(identifier)) {
      if (!COMPONENT_RE.test(identifier)) {
        throw new VersionSyntaxError(
          `numeric prerelease identifier ${JSON.stringify(identifier)} has a leading zero`,
        );
      }
      const value = Number(identifier);
      if (!Number.isSafeInteger(value) || value > MAX_VERSION_COMPONENT) {
        throw new VersionSyntaxError(
          `numeric prerelease identifier ${JSON.stringify(identifier)} exceeds the numeric bound ${String(MAX_VERSION_COMPONENT)}`,
        );
      }
      parsed.push(value);
      continue;
    }
    parsed.push(identifier);
  }
  return parsed;
}

function parseVersionBody(main: string, prerelease: string | undefined): ParsedVersion {
  const components = main.split('.');
  if (components.length !== 3) {
    throw new VersionSyntaxError(`expected MAJOR.MINOR.PATCH, got ${JSON.stringify(main)}`);
  }
  return {
    major: parseVersionComponent(components[0]!),
    minor: parseVersionComponent(components[1]!),
    patch: parseVersionComponent(components[2]!),
    prerelease: prerelease === undefined ? [] : parsePrerelease(prerelease),
  };
}

function parseComparator(token: string, where: string): Comparator {
  const dashIndex = token.indexOf('-');
  const mainPart = dashIndex === -1 ? token : token.slice(0, dashIndex);
  if (/[*xX]/.test(mainPart)) {
    throw new ContractError(
      `${where}: malformed comparator ${JSON.stringify(token)} (wildcards are outside the range grammar; declare every boundary explicitly)`,
    );
  }
  const match = COMPARATOR_RE.exec(token);
  if (match === null) {
    throw new ContractError(
      `${where}: malformed comparator ${JSON.stringify(token)} ` +
        `(expected an optional operator "^" | "~" | ">=" | "<=" | ">" | "<" | "=" followed by MAJOR.MINOR.PATCH with an optional "-prerelease")`,
    );
  }
  try {
    const op = (match[1] ?? '') as ComparatorOp;
    const version = parseVersionBody(match[2]!, match[3]?.slice(1));
    return { op, version };
  } catch (err) {
    if (err instanceof VersionSyntaxError) {
      throw new ContractError(`${where}: malformed comparator ${JSON.stringify(token)} (${err.reason})`);
    }
    throw err;
  }
}

function comparePrerelease(a: readonly (number | string)[], b: readonly (number | string)[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (typeof left === 'number' && typeof right === 'number') {
      if (left !== right) return left < right ? -1 : 1;
      continue;
    }
    if (typeof left === 'number') return -1;
    if (typeof right === 'number') return 1;
    if (left !== right) return left < right ? -1 : 1;
  }
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return 0;
}

function compareVersions(a: ParsedVersion, b: ParsedVersion): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return comparePrerelease(a.prerelease, b.prerelease);
}

function formatVersion(version: ParsedVersion): string {
  const core = `${String(version.major)}.${String(version.minor)}.${String(version.patch)}`;
  if (version.prerelease.length === 0) return core;
  return `${core}-${version.prerelease.map((part) => String(part)).join('.')}`;
}

function comparatorBounds(comparator: Comparator, where: string): RangeBounds {
  const { op, version } = comparator;
  switch (op) {
    case '=':
    case '':
      return {
        lower: { version, inclusive: true },
        upper: { version, inclusive: true },
      };
    case '>=':
      return { lower: { version, inclusive: true }, upper: undefined };
    case '>':
      return { lower: { version, inclusive: false }, upper: undefined };
    case '<=':
      return { lower: undefined, upper: { version, inclusive: true } };
    case '<':
      return { lower: undefined, upper: { version, inclusive: false } };
    case '^':
      return {
        lower: { version, inclusive: true },
        upper: { version: { major: version.major + 1, minor: 0, patch: 0, prerelease: [] }, inclusive: false },
      };
    case '~':
      return {
        lower: { version, inclusive: true },
        upper: {
          version: { major: version.major, minor: version.minor + 1, patch: 0, prerelease: [] },
          inclusive: false,
        },
      };
    default: {
      const _exhaustive: never = op;
      return _exhaustive;
    }
  }
}

function tightenLower(current: Bound | undefined, incoming: Bound): Bound {
  if (current === undefined) return incoming;
  const order = compareVersions(current.version, incoming.version);
  if (order < 0) return incoming;
  if (order > 0) return current;
  return current.inclusive ? incoming : current;
}

function tightenUpper(current: Bound | undefined, incoming: Bound): Bound {
  if (current === undefined) return incoming;
  const order = compareVersions(current.version, incoming.version);
  if (order > 0) return incoming;
  if (order < 0) return current;
  return current.inclusive ? incoming : current;
}

function combineBounds(bounds: readonly RangeBounds[]): RangeBounds {
  let lower: Bound | undefined;
  let upper: Bound | undefined;
  for (const range of bounds) {
    if (range.lower !== undefined) lower = tightenLower(lower, range.lower);
    if (range.upper !== undefined) upper = tightenUpper(upper, range.upper);
  }
  return { lower, upper };
}

function intersectionIsEmpty(bounds: RangeBounds): boolean {
  if (bounds.lower === undefined || bounds.upper === undefined) return false;
  const order = compareVersions(bounds.lower.version, bounds.upper.version);
  if (order > 0) return true;
  if (order < 0) return false;
  return !bounds.lower.inclusive || !bounds.upper.inclusive;
}

function descriptor(bounds: RangeBounds): string {
  if (
    bounds.lower !== undefined &&
    bounds.upper !== undefined &&
    compareVersions(bounds.lower.version, bounds.upper.version) === 0 &&
    bounds.lower.inclusive &&
    bounds.upper.inclusive
  ) {
    return formatVersion(bounds.lower.version);
  }
  const parts: string[] = [];
  if (bounds.lower !== undefined) {
    parts.push(`${bounds.lower.inclusive ? '>=' : '>'}${formatVersion(bounds.lower.version)}`);
  }
  if (bounds.upper !== undefined) {
    parts.push(`${bounds.upper.inclusive ? '<=' : '<'}${formatVersion(bounds.upper.version)}`);
  }
  return parts.join(' ');
}

function parseRangeParts(input: string, where: string): readonly Comparator[] {
  const tokens = input.split(/\s+/);
  if (tokens.length > MAX_COMPARATORS) {
    throw new ContractError(
      `${where}: version range has more than ${String(MAX_COMPARATORS)} comparators (got ${String(tokens.length)}; split the declaration into negotiated, bounded ranges)`,
    );
  }
  return tokens.map((token, index) => parseComparator(token, `${where}.comparator[${String(index)}]`));
}

/**
 * Parse a declared version range under the strict grammar, or refuse with the
 * concrete reason (empty, wildcard, unknown operator, leading zero, out-of-bound
 * numeric, over-long range, comparator overflow). The input string is kept
 * verbatim as the spec: negotiation never rewrites declarations silently.
 */
export function parseVersionRange(input: unknown, where = 'versionRange'): VersionRangeSpec {
  if (typeof input !== 'string') {
    throw new ContractError(
      `${where}: expected a semver version range string (e.g. "1.2.3", "^19.0.0", "~1.2.3", ">=1.0.0 <2.0.0"), got ${fmt(input)}`,
    );
  }
  if (input.trim().length === 0) {
    throw new ContractError(
      `${where}: version range must not be empty (expected e.g. "1.2.3", "^19.0.0", ">=1.0.0 <2.0.0")`,
    );
  }
  if (input.length > MAX_RANGE_LENGTH) {
    throw new ContractError(
      `${where}: version range exceeds ${String(MAX_RANGE_LENGTH)} characters (got ${String(input.length)})`,
    );
  }
  parseRangeParts(input, where);
  return input as VersionRangeSpec;
}

/**
 * Whether two declared ranges admit at least one common version. Parse errors
 * propagate as ContractError — an unparsable declaration is never "not
 * intersecting".
 */
export function versionRangesIntersect(a: string, b: string): boolean {
  const bounds = combineBounds([
    combineBounds(parseRangeParts(a, 'versionRangesIntersect.a').map((comparator) => comparatorBounds(comparator, 'versionRangesIntersect.a'))),
    combineBounds(parseRangeParts(b, 'versionRangesIntersect.b').map((comparator) => comparatorBounds(comparator, 'versionRangesIntersect.b'))),
  ]);
  return !intersectionIsEmpty(bounds);
}

/**
 * Intersect every declared range and return the canonical descriptor of the
 * common area (`>=L <U`, a single bound, or the bare version for a single
 * point). An empty intersection throws naming every declared range and stating
 * that no version satisfies them — negotiation never silently keeps the
 * nearest declaration.
 */
export function intersectVersionRanges(
  values: readonly string[],
  where: string,
): string {
  if (values.length === 0) {
    throw new ContractError(`${where}: version range intersection requires at least one declared range`);
  }
  const parsed = values.map((value, index) =>
    combineBounds(
      parseRangeParts(value, `${where}.declared[${String(index)}]`).map((comparator) =>
        comparatorBounds(comparator, `${where}.declared[${String(index)}]`),
      ),
    ),
  );
  const bounds = combineBounds(parsed);
  if (intersectionIsEmpty(bounds)) {
    throw new ContractError(
      `${where}: version range intersection is empty — no version satisfies all declared ranges ` +
        `(${values.join(' vs ')}); refusing the assembly instead of silently negotiating the nearest match`,
    );
  }
  return descriptor(bounds);
}

function parseExactVersionBody(input: string, where: string): ParsedVersion {
  if (input.length > MAX_VERSION_LENGTH) {
    throw new ContractError(
      `${where}: exact semver version exceeds ${String(MAX_VERSION_LENGTH)} characters (got ${String(input.length)})`,
    );
  }
  if (/[^0-9.\-A-Za-z]/.test(input) || !/^[0-9]+(\.[0-9]+){2}(-[0-9A-Za-z.-]+)?$/.test(input)) {
    throw new ContractError(
      `${where}: expected an exact semver version (MAJOR.MINOR.PATCH optionally with "-prerelease"; no range operators), got ${fmt(input)}`,
    );
  }
  const dashIndex = input.indexOf('-');
  const mainPart = dashIndex === -1 ? input : input.slice(0, dashIndex);
  const prerelease = dashIndex === -1 ? undefined : input.slice(dashIndex + 1);
  try {
    return parseVersionBody(mainPart, prerelease);
  } catch (err) {
    if (err instanceof VersionSyntaxError) {
      throw new ContractError(`${where}: expected an exact semver version, got ${fmt(input)} (${err.reason})`);
    }
    throw err;
  }
}

/**
 * Parse a strict exact semver version (no range operators): MAJOR.MINOR.PATCH
 * optionally with a prerelease, decimal components without leading zeros and
 * within the numeric and length bounds. Used wherever the host negotiates
 * concrete versions, so an out-of-grammar version is refused instead of
 * silently compared.
 */
export function parseExactSemverVersion(input: unknown, where = 'version'): string {
  if (typeof input !== 'string') {
    throw new ContractError(
      `${where}: expected an exact semver version (e.g. "1.2.3", "0.2.2-rc.4"), got ${fmt(input)}`,
    );
  }
  parseExactVersionBody(input, where);
  return input;
}

/**
 * Negotiate a declared range against one provided exact version: either the
 * version is admitted by the range, or a ContractError names the where, the
 * declared range, and the provided version. Parse failures on either side
 * propagate — an unparsable declaration is never "out of range" silently.
 *
 * Prerelease admission follows the semver spec, fail-closed: a version with a
 * prerelease satisfies the range only when the range explicitly declares a
 * prerelease on the same MAJOR.MINOR.PATCH core, and only when that declared
 * prerelease is on the same release channel chain (first identifier equality:
 * a range declaring alpha never admits a provided rc, and vice versa).
 * Release versions are admitted by bounds alone.
 */
export function requireVersionInRange(range: string, version: string, where = 'versionInRange'): void {
  parseVersionRange(range, `${where}.declared`);
  const candidate = parseExactVersionBody(version, `${where}.provided`);
  const comparators = parseRangeParts(range, `${where}.declared`);
  const bounds = combineBounds(
    comparators.map((comparator) => comparatorBounds(comparator, `${where}.declared`)),
  );
  assertWithinBounds(bounds, candidate, range, version, where);
  if (candidate.prerelease.length > 0 && !prereleaseAdmission(comparators, candidate)) {
    const declaredChain = declaredPrereleaseChain(comparators, candidate);
    const detail =
      declaredChain === undefined
        ? 'a prerelease version satisfies only a range that explicitly declares a prerelease on the same MAJOR.MINOR.PATCH core (semver prerelease exclusion)'
        : `declared prerelease channel "${declaredChain}" does not admit provided channel "${String(candidate.prerelease[0])}" (mixed prerelease chains fail closed)`;
    throw new ContractError(
      `${where}: prerelease version ${version} is refused by the declared range ${range} (${detail})`,
    );
  }
}

function assertWithinBounds(
  bounds: RangeBounds,
  candidate: ParsedVersion,
  range: string,
  version: string,
  where: string,
): void {
  const refuse = () =>
    new ContractError(
      `${where}: version ${version} is outside the declared range ${range} (required ${descriptor(bounds)})`,
    );
  const lower = bounds.lower;
  if (lower !== undefined) {
    const order = compareVersions(candidate, lower.version);
    if (order < 0 || (order === 0 && !lower.inclusive)) throw refuse();
  }
  const upper = bounds.upper;
  if (upper !== undefined) {
    const order = compareVersions(candidate, upper.version);
    if (order > 0 || (order === 0 && !upper.inclusive)) throw refuse();
  }
}

/** First identifier of a prerelease declared on the candidate's core, if any comparator declares one. */
function declaredPrereleaseChain(comparators: readonly Comparator[], candidate: ParsedVersion): string | undefined {
  for (const comparator of comparators) {
    const declared = comparator.version.prerelease;
    if (
      declared.length > 0 &&
      comparator.version.major === candidate.major &&
      comparator.version.minor === candidate.minor &&
      comparator.version.patch === candidate.patch
    ) {
      return String(declared[0]!);
    }
  }
  return undefined;
}

/**
 * Semver prerelease admission: the candidate's core must have an explicitly
 * prerelease-declaring comparator on the same release channel chain (first
 * identifier equality). Release-declared comparators never admit prereleases,
 * and a declared chain never admits a different provided chain.
 */
function prereleaseAdmission(comparators: readonly Comparator[], candidate: ParsedVersion): boolean {
  const providedChain = String(candidate.prerelease[0]!);
  for (const comparator of comparators) {
    const declared = comparator.version.prerelease;
    if (
      declared.length > 0 &&
      comparator.version.major === candidate.major &&
      comparator.version.minor === candidate.minor &&
      comparator.version.patch === candidate.patch &&
      String(declared[0]!) === providedChain
    ) {
      return true;
    }
  }
  return false;
}
