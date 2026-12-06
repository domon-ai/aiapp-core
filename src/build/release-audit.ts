import { readdirSync, readFileSync, type Dirent } from 'node:fs';
import { join } from 'node:path';

import { ContractError } from '../contracts/errors.js';
import { digestOf, digestOfJson, parseCompositionLock } from '../contracts/index.js';
import type { CompositionLock, Digest } from '../contracts/types.js';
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
 * machine-local paths and is byte-identical for identical input trees.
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

export interface AssembledReleaseAuditReport {
  readonly violations: readonly AssembledReleaseAuditViolation[];
  /** Deterministic digest over the canonical JSON of the sorted violations. */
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
  let lockText: string;
  try {
    lockText = readFileSync(lockPath, 'utf8');
  } catch (err) {
    throw new ContractError(
      `auditAssembledRelease: cannot read ${lockPath} — a release without its lock is not auditable: ${errText(err)}`,
    );
  }
  let lockJson: unknown;
  try {
    lockJson = JSON.parse(lockText);
  } catch (err) {
    throw new ContractError(`auditAssembledRelease: lock.json is not valid JSON: ${errText(err)}`);
  }
  return parseCompositionLock(lockJson);
}

export function auditAssembledRelease(args: AuditAssembledReleaseArgs): AssembledReleaseAuditReport {
  const lock = readLock(args.workDir);

  const artifactsDir = join(args.workDir, 'artifacts');
  let entries: Dirent<string>[];
  try {
    entries = readdirSync(artifactsDir, { withFileTypes: true });
  } catch (err) {
    throw new ContractError(`auditAssembledRelease: cannot read the artifact tree at ${artifactsDir}: ${errText(err)}`);
  }

  const declaredByHex = new Map<string, CompositionLock['artifacts'][number]>();
  for (const record of lock.artifacts) {
    declaredByHex.set(hexOf(record.digest), record);
  }

  const violations: AssembledReleaseAuditViolation[] = [];
  const bytesByHex = new Map<string, Buffer>();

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
    if (!bytesByHex.has(hex)) {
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
  return { violations, digest: digestOfJson(violations) };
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
      `assembled release audit gate: ${String(report.violations.length)} violation(s) in the release tree at ` +
        `${args.workDir} (audit digest ${report.digest}):\n  - ${lines.join('\n  - ')}`,
    );
  }
  return report;
}
