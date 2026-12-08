/**
 * Host Conformance Test Kit — shared result model, deterministic clock and
 * check runner for the four per-capability suites (appdata, secrets,
 * custom-hostnames, release-manifest).
 *
 * A check is a named unit of capability-contract behavior executed against an
 * adapter under test. Results are a discriminated union (`outcome: "pass" |
 * "fail"`) carrying the check id and deterministic diagnostics
 * (canonical-JSON rendered expected/observed), never a bare boolean.
 *
 * Suites are deterministic by construction: time comes from an injected
 * `ConformanceClock`, DNS and storage live behind the adapter, and no check
 * touches the network, the wall clock or randomness — repeated runs over the
 * same adapter are byte-identical.
 */
import { ContractError } from '../../contracts/errors.js';
import { canonicalJson } from '../../contracts/hash.js';

export type HostCapability =
  | 'appdata'
  | 'secrets'
  | 'custom-hostnames'
  | 'release-manifest'
  | 'dev-profile-isolate';

export interface ConformanceCheckPass {
  readonly outcome: 'pass';
  readonly id: string;
  readonly detail: string;
}

export interface ConformanceCheckFail {
  readonly outcome: 'fail';
  readonly id: string;
  readonly expected: string;
  readonly observed: string;
}

export type ConformanceCheckResult = ConformanceCheckPass | ConformanceCheckFail;

export interface ConformanceSuiteReport {
  readonly capability: HostCapability;
  readonly passed: boolean;
  readonly total: number;
  readonly passCount: number;
  readonly failCount: number;
  readonly checks: readonly ConformanceCheckResult[];
  readonly failures: readonly ConformanceCheckFail[];
}

export interface ConformanceClock {
  readonly now: () => number;
  advanceSeconds(delta: number): void;
}

export const CONFORMANCE_CLOCK_EPOCH_SECONDS = 1_700_000_000;

export function createConformanceClock(startEpochSeconds: number = CONFORMANCE_CLOCK_EPOCH_SECONDS): ConformanceClock {
  if (!Number.isSafeInteger(startEpochSeconds) || startEpochSeconds < 0) {
    throw new ContractError(
      `createConformanceClock: startEpochSeconds must be a non-negative safe integer, got ${JSON.stringify(startEpochSeconds)}`,
    );
  }
  let seconds = startEpochSeconds;
  return {
    now: () => seconds,
    advanceSeconds(delta: number): void {
      if (!Number.isSafeInteger(delta) || delta < 0) {
        throw new ContractError(
          `conformance clock: advanceSeconds expects a non-negative safe integer, got ${JSON.stringify(delta)}`,
        );
      }
      seconds += delta;
    },
  };
}

export interface ConformanceDeps {
  readonly clock: ConformanceClock;
}

/**
 * How a suite obtains the adapter under test. A factory receives the suite's
 * deterministic clock (an adapter that honors TTL must derive its own clock
 * from `deps.clock`); an instance form carries the clock the adapter was
 * built with so the suite can drive the same timeline.
 */
export type ConformanceAdapterSource<A> =
  | { readonly kind: 'factory'; readonly make: (deps: ConformanceDeps) => A }
  | { readonly kind: 'instance'; readonly adapter: A; readonly deps: ConformanceDeps };

export function toAdapterSource<A>(adapter: A): ConformanceAdapterSource<A> {
  return { kind: 'instance', adapter, deps: { clock: createConformanceClock() } };
}

export function resolveConformanceAdapter<A>(source: ConformanceAdapterSource<A>): {
  readonly adapter: A;
  readonly deps: ConformanceDeps;
} {
  if (source.kind === 'factory') {
    const deps: ConformanceDeps = { clock: createConformanceClock() };
    return { adapter: source.make(deps), deps };
  }
  return { adapter: source.adapter, deps: source.deps };
}

export class ConformanceCheckFailure extends Error {
  constructor(
    readonly expected: string,
    readonly observed: string,
  ) {
    super(`conformance check failure: expected ${expected}, observed ${observed}`);
    this.name = 'ConformanceCheckFailure';
  }
}

const CONFORMANCE_SECRET_RE = /\b(?:Bearer\s+[A-Za-z0-9._-]+|sk-(?:ant-)?[A-Za-z0-9_-]{6,})\b/gi;
const CONFORMANCE_UNIX_PATH_RE = /(?:\/[A-Za-z0-9._-]+){2,}/g;
const CONFORMANCE_WIN_PATH_RE = /[A-Za-z]:\\[^\s'"]+/g;

export function describeCaught(err: unknown): string {
  const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return raw
    .replace(CONFORMANCE_SECRET_RE, '[redacted]')
    .replace(CONFORMANCE_UNIX_PATH_RE, '<redacted-path>')
    .replace(CONFORMANCE_WIN_PATH_RE, '<redacted-path>');
}

export function renderConformanceValue(value: unknown): string {
  if (value === undefined) return 'undefined';
  try {
    return canonicalJson(value);
  } catch (err) {
    return `<unrenderable: ${describeCaught(err)}>`;
  }
}

export function expectEqual(label: string, expected: unknown, observed: unknown): void {
  const expectedText = renderConformanceValue(expected);
  const observedText = renderConformanceValue(observed);
  if (expectedText !== observedText) {
    throw new ConformanceCheckFailure(`${label} = ${expectedText}`, `${label} = ${observedText}`);
  }
}

export function expectTrue(label: string, expectedDescription: string, condition: boolean, observedDescription: string): void {
  if (!condition) {
    throw new ConformanceCheckFailure(`${label}: ${expectedDescription}`, `${label}: ${observedDescription}`);
  }
}

export interface ExpectedErrorShape {
  readonly name?: string;
  readonly messageIncludes?: readonly string[];
  readonly messageExcludes?: readonly string[];
}

export function expectError(label: string, run: () => unknown, shape: ExpectedErrorShape): void {
  let caught: unknown;
  let returned = false;
  try {
    run();
    returned = true;
  } catch (err) {
    caught = err;
  }
  assertErrorOutcome(label, returned, caught, shape);
}

/** Async twin of `expectError`: contract rejections count as throws. */
export async function expectAsyncError(label: string, run: () => Promise<unknown>, shape: ExpectedErrorShape): Promise<void> {
  let caught: unknown;
  let returned = false;
  try {
    await run();
    returned = true;
  } catch (err) {
    caught = err;
  }
  assertErrorOutcome(label, returned, caught, shape);
}

function assertErrorOutcome(label: string, returned: boolean, caught: unknown, shape: ExpectedErrorShape): void {
  if (returned) {
    throw new ConformanceCheckFailure(
      `${label}: expected ${describeErrorShape(shape)}`,
      `${label}: call returned normally`,
    );
  }
  const name = caught instanceof Error ? caught.name : typeof caught;
  const message = caught instanceof Error ? caught.message : String(caught);
  const problems: string[] = [];
  if (shape.name !== undefined && name !== shape.name) {
    problems.push(`error name ${JSON.stringify(name)} is not ${JSON.stringify(shape.name)}`);
  }
  for (const part of shape.messageIncludes ?? []) {
    if (!message.includes(part)) problems.push(`message missing ${JSON.stringify(part)}`);
  }
  for (const part of shape.messageExcludes ?? []) {
    if (message.includes(part)) problems.push(`message unexpectedly contains ${JSON.stringify(part)}`);
  }
  if (problems.length > 0) {
    throw new ConformanceCheckFailure(
      `${label}: expected ${describeErrorShape(shape)}`,
      `${label}: observed ${name}: ${message}`,
    );
  }
}

function describeErrorShape(shape: ExpectedErrorShape): string {
  const parts: string[] = [shape.name === undefined ? 'an Error' : shape.name];
  if (shape.messageIncludes !== undefined && shape.messageIncludes.length > 0) {
    parts.push(`message containing ${shape.messageIncludes.map((part) => JSON.stringify(part)).join(' and ')}`);
  }
  if (shape.messageExcludes !== undefined && shape.messageExcludes.length > 0) {
    parts.push(`message excluding ${shape.messageExcludes.map((part) => JSON.stringify(part)).join(' and ')}`);
  }
  return parts.join(', ');
}

export interface ConformanceCheck {
  readonly id: string;
  readonly run: () => string | Promise<string>;
}

export async function runConformanceChecks(checks: readonly ConformanceCheck[]): Promise<readonly ConformanceCheckResult[]> {
  const results: ConformanceCheckResult[] = [];
  for (const check of checks) {
    try {
      const detail = await check.run();
      results.push({ outcome: 'pass', id: check.id, detail });
    } catch (err) {
      results.push(failResult(check.id, err));
    }
  }
  return results;
}

function failResult(id: string, err: unknown): ConformanceCheckFail {
  if (err instanceof ConformanceCheckFailure) {
    return { outcome: 'fail', id, expected: err.expected, observed: err.observed };
  }
  return {
    outcome: 'fail',
    id,
    expected: `${id} completes without an unexpected error`,
    observed: describeCaught(err),
  };
}

export function conformanceSuiteReport(capability: HostCapability, checks: readonly ConformanceCheckResult[]): ConformanceSuiteReport {
  const failures = checks.filter((check): check is ConformanceCheckFail => check.outcome === 'fail');
  return {
    capability,
    passed: failures.length === 0,
    total: checks.length,
    passCount: checks.length - failures.length,
    failCount: failures.length,
    checks,
    failures,
  };
}

export function formatConformanceReports(reports: readonly ConformanceSuiteReport[]): string {
  const lines: string[] = [];
  for (const report of reports) {
    lines.push(`${report.capability}: ${report.passed ? 'pass' : 'fail'} (${String(report.passCount)}/${String(report.total)} checks)`);
    for (const check of report.checks) {
      if (check.outcome === 'pass') {
        lines.push(`  pass ${check.id}`);
      } else {
        lines.push(`  FAIL ${check.id}`);
        lines.push(`    expected: ${check.expected}`);
        lines.push(`    observed: ${check.observed}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}
