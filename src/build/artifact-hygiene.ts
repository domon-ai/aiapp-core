import { lstatSync, readdirSync, readFileSync, type Dirent } from 'node:fs';
import { join } from 'node:path';

import { ContractError } from '../contracts/index.js';

const HOST_PATH_PREFIXES: readonly string[] = [
  ['/', 'home', '/'].join(''),
  ['/', 'Users', '/'].join(''),
  ['/', 'tmp', '/'].join(''),
];
const RAW_BUILD_REPORT_NAMES: ReadonlySet<string> = new Set(['frontend-build.json', 'build-manifest.json']);

const HOST_PATH_LIKE_RE = new RegExp(
  `(?:\\/(?:${HOST_PATH_PREFIXES.map((prefix) => prefix.slice(1, -1)).join('|')})\\/[^\\s"'\`),;:\\]]*)` +
    `|[A-Za-z]:\\\\[^\\s"']+`,
  'g',
);

/**
 * The build error face follows the same host-path policy as the artifacts it
 * produces: thrown diagnostics carry named codes and safe context (declared
 * relative entries, plugin ids, digests) and never a host filesystem path.
 */
export function redactHostPaths(text: string): string {
  return text.replace(HOST_PATH_LIKE_RE, '<host-path>');
}

export type ArtifactHygieneViolation =
  | { readonly kind: 'sourcemap'; readonly path: string }
  | { readonly kind: 'env_file'; readonly path: string }
  | { readonly kind: 'raw_build_report'; readonly path: string; readonly reportName: string }
  | { readonly kind: 'python_bytecode'; readonly path: string }
  | { readonly kind: 'host_path_leak'; readonly path: string; readonly leakedPrefix: string };

export interface ArtifactHygieneReport {
  readonly rootDir: string;
  readonly violations: readonly ArtifactHygieneViolation[];
}

export interface AuditArtifactTreeArgs {
  readonly rootDir: string;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function nameViolationOf(name: string, relPath: string): ArtifactHygieneViolation | undefined {
  if (name.endsWith('.map')) {
    return { kind: 'sourcemap', path: relPath };
  }
  if (name === '.env' || name.toLowerCase().startsWith('.env.')) {
    return { kind: 'env_file', path: relPath };
  }
  if (RAW_BUILD_REPORT_NAMES.has(name)) {
    return { kind: 'raw_build_report', path: relPath, reportName: name };
  }
  if (name.endsWith('.pyc') || name === '__pycache__') {
    return { kind: 'python_bytecode', path: relPath };
  }
  return undefined;
}

function contentLeakOf(absPath: string, relPath: string): ArtifactHygieneViolation | undefined {
  let bytes: Buffer;
  try {
    bytes = readFileSync(absPath);
  } catch (err) {
    throw new ContractError(`auditArtifactTree: cannot read file ${relPath} in the artifact tree: ${errText(err)}`);
  }
  for (const prefix of HOST_PATH_PREFIXES) {
    if (bytes.includes(prefix)) {
      return { kind: 'host_path_leak', path: relPath, leakedPrefix: prefix };
    }
  }
  return undefined;
}

function compareViolations(a: ArtifactHygieneViolation, b: ArtifactHygieneViolation): number {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  return 0;
}

/**
 * Fail-closed audit of a build artifact tree (typically workDir/artifacts/).
 * Reports sourcemaps, env files, private raw build reports, Python bytecode,
 * and host path prefix leaks as structured violations. Missing or unreadable
 * tree entries throw instead of passing silently; a returned report is
 * authoritative: an empty violations list means the scan saw the whole tree.
 */
export function auditArtifactTree(args: AuditArtifactTreeArgs): ArtifactHygieneReport {
  const rootDir = args.rootDir;
  const violations: ArtifactHygieneViolation[] = [];

  const visit = (dir: string, relDir: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      throw new ContractError(
        redactHostPaths(
          `auditArtifactTree: cannot read artifact tree directory ${relDir === '' ? rootDir : relDir}: ${errText(err)}`,
        ),
      );
    }
    for (const entry of entries) {
      const absPath = join(dir, entry.name);
      const relPath = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
      if (entry.name === '__pycache__' && (entry.isDirectory() || entry.isSymbolicLink())) {
        violations.push({ kind: 'python_bytecode', path: relPath });
        continue;
      }
      if (entry.isDirectory()) {
        visit(absPath, relPath);
        continue;
      }
      const byName = nameViolationOf(entry.name, relPath);
      if (byName !== undefined) {
        violations.push(byName);
        continue;
      }
      if (entry.isFile()) {
        const byContent = contentLeakOf(absPath, relPath);
        if (byContent !== undefined) {
          violations.push(byContent);
        }
      }
    }
  };

  let rootStat;
  try {
    rootStat = lstatSync(rootDir);
  } catch (err) {
    throw new ContractError(redactHostPaths(`auditArtifactTree: artifact tree root is missing or unreadable at ${rootDir}: ${errText(err)}`));
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new ContractError(
      redactHostPaths(
        `auditArtifactTree: refusing symlinked or non-directory artifact tree root (must be a non-symlink directory) at ${rootDir}`,
      ),
    );
  }
  visit(rootDir, '');
  violations.sort(compareViolations);
  return { rootDir, violations };
}

export function formatArtifactHygieneViolation(violation: ArtifactHygieneViolation): string {
  switch (violation.kind) {
    case 'sourcemap':
      return `sourcemap: ${violation.path}`;
    case 'env_file':
      return `env_file: ${violation.path}`;
    case 'raw_build_report':
      return `raw_build_report: ${violation.path} (${violation.reportName})`;
    case 'python_bytecode':
      return `python_bytecode: ${violation.path}`;
    case 'host_path_leak':
      return `host_path_leak: ${violation.path} (${violation.leakedPrefix})`;
    default: {
      const _exhaustive: never = violation;
      return _exhaustive;
    }
  }
}

/**
 * Block packaging and verification on any artifact hygiene violation: throws
 * one ContractError listing every violation found in the tree, and returns the
 * clean report otherwise.
 */
export function assertArtifactTreeHygiene(args: AuditArtifactTreeArgs): ArtifactHygieneReport {
  const report = auditArtifactTree(args);
  if (report.violations.length > 0) {
    const lines = report.violations.map(formatArtifactHygieneViolation);
    throw new ContractError(
      redactHostPaths(
        `artifact hygiene gate: ${String(report.violations.length)} violation(s) in artifact tree at ` +
          `${report.rootDir}: unapproved or tainted artifact tree entries; packaging and verification are blocked:\n` +
          `  - ${lines.join('\n  - ')}`,
      ),
    );
  }
  return report;
}
