import { lstatSync, readdirSync, readFileSync, type Dirent } from 'node:fs';
import { join } from 'node:path';

import { ContractError } from '../contracts/errors.js';
import { canonicalJson, digestOf, digestOfJson, parseCompositionLock } from '../contracts/index.js';
import type { CompositionLock, Digest } from '../contracts/types.js';
import { fmt } from '../contracts/validate.js';
import { redactHostPaths } from './artifact-hygiene.js';
import { parseJsonText } from './repro-json.js';
import {
  integrityForBytes,
  isServedHtmlArtifactRole,
  parseHtmlResourceRefs,
} from './html-integrity.js';

/**
 * Static audit surface over an assembled release tree (`workDir/lock.json` +
 * `workDir/artifacts/`): every locked artifact resolves to a byte-exact
 * content-addressed file, the artifact tree carries no undeclared or
 * unaddressable entries, and every resource reference of a served HTML
 * artifact resolves inside the tree with a matching SRI. The report carries no
 * machine-local paths and is byte-identical for identical input trees. The
 * report digest binds the FULL audited artifact set (lock digest + every
 * locked artifact digest) alongside the violations, so a report can never be
 * spliced across different artifact sets.
 */
export type AssembledReleaseAuditViolation =
  | { readonly kind: 'missing_artifact'; readonly role: string; readonly path: string }
  | {
      readonly kind: 'digest_mismatch';
      readonly role: string;
      readonly path: string;
      readonly declared: Digest;
      readonly actual: Digest;
    }
  | {
      readonly kind: 'byte_size_mismatch';
      readonly role: string;
      readonly path: string;
      readonly declared: number;
      readonly actual: number;
    }
  | { readonly kind: 'undeclared_file'; readonly path: string }
  | { readonly kind: 'unaddressable_entry'; readonly path: string; readonly detail: string }
  | {
      readonly kind: 'unresolved_reference';
      readonly role: string;
      readonly path: string;
      readonly url: string;
    }
  | {
      readonly kind: 'reference_missing_integrity';
      readonly role: string;
      readonly path: string;
      readonly url: string;
    }
  | {
      readonly kind: 'reference_integrity_mismatch';
      readonly role: string;
      readonly path: string;
      readonly url: string;
      readonly declared: string;
      readonly actual: string;
    };

/** The audited artifact set a report is bound to: the lock digest plus every locked artifact digest. */
export interface AssembledReleaseAuditAudited {
  /** Deterministic digest over the canonical JSON of the parsed composition lock. */
  readonly lockDigest: Digest;
  /** Every locked artifact, sorted by digest hex. */
  readonly artifacts: readonly { readonly role: string; readonly digest: Digest }[];
}

export interface AssembledReleaseAuditReport {
  /** The artifact set this report was computed over (hash-chain binding). */
  readonly audited: AssembledReleaseAuditAudited;
  readonly violations: readonly AssembledReleaseAuditViolation[];
  /**
   * Deterministic digest over the canonical JSON of `{audited, violations}`:
   * tampering the report OR the audited tree changes the digest.
   */
  readonly digest: Digest;
}

export interface AuditAssembledReleaseArgs {
  readonly workDir: string;
}

const ARTIFACT_FILE_RE = /^[0-9a-f]{64}$/;
const ASSET_URL_RE = /^\/assets\/([0-9a-f]{64})\.js$/;

function hexOf(digest: Digest): string {
  return digest.slice('sha256:'.length);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function compareViolations(a: AssembledReleaseAuditViolation, b: AssembledReleaseAuditViolation): number {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
  return 0;
}

function readLock(workDir: string): CompositionLock {
  const lockPath = join(workDir, 'lock.json');
  let lockStat;
  try {
    lockStat = lstatSync(lockPath);
  } catch (err) {
    throw new ContractError(
      redactHostPaths(
        `auditAssembledRelease: cannot read ${lockPath} — a release without its lock is not auditable: ${errText(err)}`,
      ),
    );
  }
  if (lockStat.isSymbolicLink() || !lockStat.isFile()) {
    throw new ContractError(
      redactHostPaths(`auditAssembledRelease: ${lockPath} must be a regular non-symlink file`),
    );
  }
  let lockText: string;
  try {
    lockText = readFileSync(lockPath, 'utf8');
  } catch (err) {
    throw new ContractError(
      redactHostPaths(
        `auditAssembledRelease: cannot read ${lockPath} — a release without its lock is not auditable: ${errText(err)}`,
      ),
    );
  }
  const lockJson = parseJsonText(lockText, lockPath, 'lock.json');
  return parseCompositionLock(lockJson);
}

export function auditAssembledRelease(args: AuditAssembledReleaseArgs): AssembledReleaseAuditReport {
  const lock = readLock(args.workDir);

  const artifactsDir = join(args.workDir, 'artifacts');
  let artifactsStat;
  try {
    artifactsStat = lstatSync(artifactsDir);
  } catch (err) {
    throw new ContractError(
      redactHostPaths(`auditAssembledRelease: cannot read the artifact tree at ${artifactsDir}: ${errText(err)}`),
    );
  }
  if (artifactsStat.isSymbolicLink() || !artifactsStat.isDirectory()) {
    throw new ContractError(
      redactHostPaths(`auditAssembledRelease: artifact tree at ${artifactsDir} must be a non-symlink directory`),
    );
  }
  let entries: Dirent<string>[];
  try {
    entries = readdirSync(artifactsDir, { withFileTypes: true });
  } catch (err) {
    throw new ContractError(
      redactHostPaths(`auditAssembledRelease: cannot read the artifact tree at ${artifactsDir}: ${errText(err)}`),
    );
  }

  const declaredByHex = new Map<string, CompositionLock['artifacts'][number]>();
  for (const record of lock.artifacts) {
    declaredByHex.set(hexOf(record.digest), record);
  }

  const violations: AssembledReleaseAuditViolation[] = [];
  const bytesByHex = new Map<string, Buffer>();
  const reportedMissingHexes = new Set<string>();

  for (const entry of entries) {
    const relPath = `artifacts/${entry.name}`;
    if (!entry.isFile()) {
      violations.push({
        kind: 'unaddressable_entry',
        path: relPath,
        detail: entry.isDirectory() ? 'directory inside the content-addressed artifact tree' : 'non-regular entry',
      });
      continue;
    }
    const record = declaredByHex.get(entry.name);
    if (record === undefined || !ARTIFACT_FILE_RE.test(entry.name)) {
      violations.push({ kind: 'undeclared_file', path: relPath });
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(artifactsDir, entry.name));
    } catch (err) {
      reportedMissingHexes.add(entry.name);
      violations.push({ kind: 'missing_artifact', role: record.role, path: relPath });
      continue;
    }
    bytesByHex.set(entry.name, bytes);
    const actualDigest = digestOf(bytes);
    if (actualDigest !== record.digest) {
      violations.push({
        kind: 'digest_mismatch',
        role: record.role,
        path: relPath,
        declared: record.digest,
        actual: actualDigest,
      });
      continue;
    }
    if (bytes.byteLength !== record.byteSize) {
      violations.push({
        kind: 'byte_size_mismatch',
        role: record.role,
        path: relPath,
        declared: record.byteSize,
        actual: bytes.byteLength,
      });
    }
  }

  for (const record of lock.artifacts) {
    const hex = hexOf(record.digest);
    if (!bytesByHex.has(hex) && !reportedMissingHexes.has(hex)) {
      violations.push({ kind: 'missing_artifact', role: record.role, path: `artifacts/${hex}` });
    }
  }

  for (const record of lock.artifacts) {
    if (!isServedHtmlArtifactRole(record.role)) continue;
    const htmlBytes = bytesByHex.get(hexOf(record.digest));
    if (htmlBytes === undefined) continue;
    const htmlPath = `artifacts/${hexOf(record.digest)}`;
    for (const ref of parseHtmlResourceRefs(htmlBytes.toString('utf8'))) {
      const match = ASSET_URL_RE.exec(ref.url);
      const referencedHex = match?.[1];
      if (referencedHex === undefined || !bytesByHex.has(referencedHex)) {
        violations.push({ kind: 'unresolved_reference', role: record.role, path: htmlPath, url: ref.url });
        continue;
      }
      const actualIntegrity = integrityForBytes(bytesByHex.get(referencedHex)!);
      if (ref.integrity === null) {
        violations.push({
          kind: 'reference_missing_integrity',
          role: record.role,
          path: htmlPath,
          url: ref.url,
        });
      } else if (ref.integrity !== actualIntegrity) {
        violations.push({
          kind: 'reference_integrity_mismatch',
          role: record.role,
          path: htmlPath,
          url: ref.url,
          declared: ref.integrity,
          actual: actualIntegrity,
        });
      }
    }
  }

  violations.sort(compareViolations);
  const audited: AssembledReleaseAuditAudited = {
    lockDigest: digestOfJson(lock),
    artifacts: lock.artifacts
      .map((record) => ({ role: record.role, digest: record.digest }))
      .sort((a, b) => (a.digest < b.digest ? -1 : 1)),
  };
  return { audited, violations, digest: digestOfJson({ audited, violations }) };
}

export function formatAssembledReleaseAuditViolation(violation: AssembledReleaseAuditViolation): string {
  switch (violation.kind) {
    case 'missing_artifact':
      return `missing_artifact: ${violation.path} (role ${violation.role})`;
    case 'digest_mismatch':
      return `digest_mismatch: ${violation.path} (role ${violation.role}; declared ${violation.declared}, actual ${violation.actual})`;
    case 'byte_size_mismatch':
      return `byte_size_mismatch: ${violation.path} (role ${violation.role}; declared ${String(violation.declared)}, actual ${String(violation.actual)})`;
    case 'undeclared_file':
      return `undeclared_file: ${violation.path}`;
    case 'unaddressable_entry':
      return `unaddressable_entry: ${violation.path} (${violation.detail})`;
    case 'unresolved_reference':
      return `unresolved_reference: ${violation.url} referenced by ${violation.path} (role ${violation.role}) is not inside the artifact tree`;
    case 'reference_missing_integrity':
      return `reference_missing_integrity: ${violation.url} referenced by ${violation.path} (role ${violation.role}) carries no integrity attribute`;
    case 'reference_integrity_mismatch':
      return `reference_integrity_mismatch: ${violation.url} referenced by ${violation.path} (role ${violation.role}; declared ${violation.declared}, actual ${violation.actual})`;
    default: {
      const _exhaustive: never = violation;
      return _exhaustive;
    }
  }
}

/**
 * Fail-closed gate over the static audit: throws one ContractError listing
 * every violation found in the assembled release tree, returns the clean
 * report otherwise.
 */
export function assertAssembledReleaseAudit(args: AuditAssembledReleaseArgs): AssembledReleaseAuditReport {
  const report = auditAssembledRelease(args);
  if (report.violations.length > 0) {
    const lines = report.violations.map(formatAssembledReleaseAuditViolation);
    throw new ContractError(
      redactHostPaths(
        `assembled release audit gate: ${String(report.violations.length)} violation(s) in the release tree at ` +
          `${args.workDir} (audit digest ${report.digest}):\n  - ${lines.join('\n  - ')}`,
      ),
    );
  }
  return report;
}

const REPORT_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

function expectReportDigest(value: unknown, where: string): Digest {
  if (typeof value !== 'string' || !REPORT_DIGEST_RE.test(value)) {
    throw new ContractError(
      `audit report verification: ${where} must be "sha256:" followed by 64 lowercase hex characters, got ${fmt(value)}`,
    );
  }
  return value;
}

function expectReportRole(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ContractError(`${where}: expected a non-empty role string, got ${fmt(value)}`);
  }
  return value;
}

/** Strict boundary parse of a serialized audit report (plain object or JSON text); any foreign shape is a ContractError, never a TypeError. */
function parseAuditReport(raw: unknown): {
  readonly audited: AssembledReleaseAuditAudited;
  readonly violations: readonly unknown[];
  readonly digest: Digest;
} {
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    candidate = parseJsonText(raw, 'audit-report', 'audit report');
  }
  const parsed = expectRecord(candidate, 'audit report verification: the report');
  const auditedRaw = expectRecord(parsed['audited'], 'audit report verification: the report.audited');
  const lockDigest = expectReportDigest(auditedRaw['lockDigest'], 'the report.audited.lockDigest');
  const artifactsRaw = auditedRaw['artifacts'];
  if (!Array.isArray(artifactsRaw)) {
    throw new ContractError(
      `audit report verification: the report.audited.artifacts must be an array, got ${fmt(artifactsRaw)}`,
    );
  }
  const artifacts = artifactsRaw.map((item: unknown, index: number) => {
    const entry = expectRecord(item, `audit report verification: the report.audited.artifacts[${index}]`);
    return {
      role: expectReportRole(entry['role'], `audit report verification: the report.audited.artifacts[${index}].role`),
      digest: expectReportDigest(
        entry['digest'],
        `audit report verification: the report.audited.artifacts[${index}].digest`,
      ),
    };
  });
  if (!Array.isArray(parsed['violations'])) {
    throw new ContractError(
      `audit report verification: the report.violations must be an array, got ${fmt(parsed['violations'])}`,
    );
  }
  const digest = expectReportDigest(parsed['digest'], 'the report.digest');
  return { audited: { lockDigest, artifacts }, violations: parsed['violations'], digest };
}

function expectRecord(value: unknown, description: string): Record<string, unknown> {
  if (!isRecordValue(value)) {
    throw new ContractError(`${description} must be a plain object, got ${fmt(value)}`);
  }
  return value;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Service/load-period re-verification of a serialized audit report against the
 * LIVE release tree. Four fail-closed checks, in order: the report parses
 * strictly (object or JSON text, sha256 labels only); its audited block
 * matches the current lock digest and artifact set exactly; its digest equals
 * the digest recomputed over its own `{audited, violations}` (forged report
 * content refuses); and its violations equal the freshly recomputed audit of
 * the live tree (tampered bytes refuse). Returns the live report on success.
 */
export function verifyAssembledReleaseAuditReport(
  report: unknown,
  args: AuditAssembledReleaseArgs,
): AssembledReleaseAuditReport {
  const parsed = parseAuditReport(report);
  const live = auditAssembledRelease(args);
  if (
    parsed.audited.lockDigest !== live.audited.lockDigest ||
    canonicalJson(parsed.audited.artifacts) !== canonicalJson(live.audited.artifacts)
  ) {
    throw new ContractError(
      `audit report verification: the report's audited artifact set (lock ${parsed.audited.lockDigest}, ` +
        `${String(parsed.audited.artifacts.length)} artifact(s)) does not match the release tree ` +
        `(lock ${live.audited.lockDigest}, ${String(live.audited.artifacts.length)} artifact(s))`,
    );
  }
  const reportSelfDigest = digestOfJson({ audited: parsed.audited, violations: parsed.violations });
  if (reportSelfDigest !== parsed.digest) {
    throw new ContractError(
      `audit report verification: the report digest (${parsed.digest}) does not bind the report content ` +
        `(${reportSelfDigest}) — the report has been tampered with`,
    );
  }
  if (canonicalJson(parsed.violations) !== canonicalJson(live.violations)) {
    throw new ContractError(
      `audit report verification: the report reflects ${String(parsed.violations.length)} violation(s) but the ` +
        `live tree audits ${String(live.violations.length)} violation(s) — the audited bytes have changed since the report was produced`,
    );
  }
  return live;
}
