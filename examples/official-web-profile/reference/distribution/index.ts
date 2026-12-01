import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

export const PINNED_DSH_COMMIT = '3f321d32bfe382212a8ed8785c1d47a5a300aa23';
export const PINNED_DSH_TAG = 'dsh-v0.2.2-rc.4';
export const PINNED_DSH_VERSION = '0.2.2-rc.4';

export type DistributionRejectionReason =
  | 'source-only-snapshot'
  | 'incomplete-or-sdk-only'
  | 'non-official-product-candidate'
  | 'version-or-commit-mismatch'
  | 'corrupted-manifest';

export interface DistributionRejection {
  candidatePath: string;
  reason: DistributionRejectionReason;
  detail: string;
}

export interface OfficialWebDistributionOptions {
  indexDirs?: string[];
  expectedCommit?: string;
  expectedTag?: string;
}

export interface OfficialWebDistributionPaths {
  rootDir: string;
  packageName: string;
  version: string;
  commit: string | null;
  tag: string | null;
  cliEntryPath: string;
  frontendIndexPath: string;
  webAppEntryPath: string;
  nodeModulesDir: string;
}

export interface OfficialWebDistributionResult {
  available: boolean;
  expectedCommit: string;
  expectedTag: string;
  expectedVersion: string;
  distribution: OfficialWebDistributionPaths | null;
  candidatesChecked: string[];
  rejections: DistributionRejection[];
  nextRequiredInput: string | null;
}

interface CandidateDescriptor {
  candidatePath: string;
  commit?: string;
  tag?: string;
  version?: string;
}

interface ParsedPackageJson {
  name?: unknown;
  version?: unknown;
  commit?: unknown;
  tag?: unknown;
  gitHead?: unknown;
  dsh?: {
    commit?: unknown;
    tag?: unknown;
  };
}

const INDEX_MANIFEST_FILES = [
  'index.json',
  'manifest.json',
  'distribution.json',
  'distributions.json',
] as const;

const OFFICIAL_ROOT_PACKAGES = new Set([
  '@deepseek-ai/dsh-root',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh',
]);

function isDirectory(targetPath: string): boolean {
  try {
    return statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function isFile(targetPath: string): boolean {
  try {
    return statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

function findFirstExistingFile(rootDir: string, relativePaths: readonly string[]): string | null {
  for (const rel of relativePaths) {
    const full = join(rootDir, rel);
    if (isFile(full)) {
      return full;
    }
  }
  return null;
}

function findFirstExistingDir(rootDir: string, relativePaths: readonly string[]): string | null {
  for (const rel of relativePaths) {
    const full = join(rootDir, rel);
    if (isDirectory(full)) {
      return full;
    }
  }
  return null;
}

function resolveIndexDirs(options?: OfficialWebDistributionOptions): string[] {
  const rawDirs =
    options?.indexDirs !== undefined
      ? options.indexDirs
      : (process.env.DSH_DISTRIBUTION_INDEX_DIR?.split(delimiter).filter(Boolean) ?? []);

  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const dir of rawDirs) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const abs = resolve(trimmed);
    if (!seen.has(abs)) {
      seen.add(abs);
      resolved.push(abs);
    }
  }
  return resolved;
}

function readJsonObject(filePath: string): { ok: true; value: unknown } | { ok: false; detail: string } {
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') {
      return { ok: false, detail: `Manifest ${filePath} must contain a JSON object or array.` };
    }
    return { ok: true, value: parsed };
  } catch (err) {
    return {
      ok: false,
      detail: `Failed to parse JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function extractCandidatesFromIndexValue(
  indexDir: string,
  value: unknown,
): CandidateDescriptor[] {
  const results: CandidateDescriptor[] = [];

  const pushEntry = (entry: unknown): void => {
    if (typeof entry === 'string' && entry.trim().length > 0) {
      results.push({ candidatePath: resolve(indexDir, entry.trim()) });
      return;
    }
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const obj = entry as Record<string, unknown>;
      const rawPath = asOptionalString(obj.path) ?? asOptionalString(obj.rootDir) ?? asOptionalString(obj.dir);
      if (rawPath) {
        results.push({
          candidatePath: resolve(indexDir, rawPath),
          commit: asOptionalString(obj.commit),
          tag: asOptionalString(obj.tag),
          version: asOptionalString(obj.version),
        });
      }
    }
  };

  if (Array.isArray(value)) {
    for (const item of value) {
      pushEntry(item);
    }
    return results;
  }

  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.candidates)) {
      for (const item of obj.candidates) pushEntry(item);
    }
    if (Array.isArray(obj.distributions)) {
      for (const item of obj.distributions) pushEntry(item);
    }
    pushEntry(obj);
  }

  return results;
}

function collectCandidatesFromIndexDir(
  indexDir: string,
  candidatesChecked: string[],
  rejections: DistributionRejection[],
): CandidateDescriptor[] {
  if (!isDirectory(indexDir)) {
    return [];
  }

  const byPath = new Map<string, CandidateDescriptor>();
  const addCandidate = (desc: CandidateDescriptor): void => {
    if (!byPath.has(desc.candidatePath)) {
      byPath.set(desc.candidatePath, desc);
    }
  };

  for (const manifestName of INDEX_MANIFEST_FILES) {
    const manifestPath = join(indexDir, manifestName);
    if (!existsSync(manifestPath)) continue;

    const parsed = readJsonObject(manifestPath);
    if (!parsed.ok) {
      candidatesChecked.push(manifestPath);
      rejections.push({
        candidatePath: manifestPath,
        reason: 'corrupted-manifest',
        detail: parsed.detail,
      });
      continue;
    }

    for (const desc of extractCandidatesFromIndexValue(indexDir, parsed.value)) {
      addCandidate(desc);
    }
  }

  const looksLikeSelfCandidate =
    isFile(join(indexDir, 'package.json')) ||
    isFile(join(indexDir, 'dsh-candidate.json')) ||
    existsSync(join(indexDir, 'api', 'laimon_api')) ||
    existsSync(join(indexDir, 'host', 'dsh_host'));

  if (looksLikeSelfCandidate) {
    addCandidate({ candidatePath: indexDir });
  }

  try {
    const entries = readdirSync(indexDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') {
        continue;
      }
      const subPath = join(indexDir, entry.name);
      if (entry.isDirectory() || (entry.isSymbolicLink() && isDirectory(subPath))) {
        addCandidate({ candidatePath: subPath });
      }
    }
  } catch {
    // Ignore unreadable index directories
  }

  return [...byPath.values()];
}

function hasNonOfficialProductMarkers(candidatePath: string): string | null {
  const markers = ['dsh-candidate.json', join('api', 'laimon_api'), join('host', 'dsh_host')];
  for (const marker of markers) {
    if (existsSync(join(candidatePath, marker))) {
      return marker;
    }
  }
  return null;
}

function evaluateCandidate(
  descriptor: CandidateDescriptor,
  expectedCommit: string,
  expectedTag: string,
):
  | { valid: true; distribution: OfficialWebDistributionPaths }
  | { valid: false; rejection: DistributionRejection } {
  const { candidatePath } = descriptor;

  if (!isDirectory(candidatePath)) {
    return {
      valid: false,
      rejection: {
        candidatePath,
        reason: 'incomplete-or-sdk-only',
        detail: 'Candidate path does not exist or is not a directory.',
      },
    };
  }

  const productMarker = hasNonOfficialProductMarkers(candidatePath);
  if (productMarker) {
    return {
      valid: false,
      rejection: {
        candidatePath,
        reason: 'non-official-product-candidate',
        detail: `Detected non-official product marker (${productMarker}).`,
      },
    };
  }

  const pkgPath = join(candidatePath, 'package.json');
  if (!isFile(pkgPath)) {
    return {
      valid: false,
      rejection: {
        candidatePath,
        reason: 'incomplete-or-sdk-only',
        detail: 'Missing package.json in candidate directory.',
      },
    };
  }

  const pkgRead = readJsonObject(pkgPath);
  if (!pkgRead.ok || Array.isArray(pkgRead.value)) {
    return {
      valid: false,
      rejection: {
        candidatePath,
        reason: 'corrupted-manifest',
        detail: pkgRead.ok ? `Expected JSON object in ${pkgPath}.` : pkgRead.detail,
      },
    };
  }

  const pkg = pkgRead.value as ParsedPackageJson;
  const packageName = asOptionalString(pkg.name);
  const packageVersion = asOptionalString(pkg.version);
  if (!packageName || !packageVersion) {
    return {
      valid: false,
      rejection: {
        candidatePath,
        reason: 'corrupted-manifest',
        detail: 'package.json is missing required string fields "name" or "version".',
      },
    };
  }

  if (packageName.includes('laimon')) {
    return {
      valid: false,
      rejection: {
        candidatePath,
        reason: 'non-official-product-candidate',
        detail: `Package ${packageName} is a non-official product candidate.`,
      },
    };
  }

  if (!OFFICIAL_ROOT_PACKAGES.has(packageName)) {
    return {
      valid: false,
      rejection: {
        candidatePath,
        reason: 'incomplete-or-sdk-only',
        detail: `Package ${packageName} is an SDK, core-only, or single-plugin package rather than the full official Web distribution.`,
      },
    };
  }

  const candidateCommit =
    descriptor.commit ??
    asOptionalString(pkg.dsh?.commit) ??
    asOptionalString(pkg.commit) ??
    asOptionalString(pkg.gitHead) ??
    null;
  const candidateTag =
    descriptor.tag ??
    asOptionalString(pkg.dsh?.tag) ??
    asOptionalString(pkg.tag) ??
    null;

  if (
    packageVersion !== PINNED_DSH_VERSION ||
    (descriptor.version !== undefined && descriptor.version !== PINNED_DSH_VERSION) ||
    (candidateCommit !== null && candidateCommit !== expectedCommit) ||
    (candidateTag !== null && candidateTag !== expectedTag)
  ) {
    return {
      valid: false,
      rejection: {
        candidatePath,
        reason: 'version-or-commit-mismatch',
        detail: `Expected version=${PINNED_DSH_VERSION}, commit=${expectedCommit}, tag=${expectedTag}; got version=${packageVersion}, commit=${candidateCommit ?? 'none'}, tag=${candidateTag ?? 'none'}.`,
      },
    };
  }

  const cliEntryPath = findFirstExistingFile(candidatePath, [
    join('apps', 'cli', 'lib', 'bin.js'),
    join('node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    join('node_modules', '.bin', 'dsh'),
    join('bin', 'dsh'),
  ]);

  const frontendIndexPath = findFirstExistingFile(candidatePath, [
    join('apps', 'web', 'dist', 'index.html'),
    join('packages', 'bundle', 'web-app', 'node_modules', '@deepseek-ai', 'dsh-web-frontend', 'dist', 'index.html'),
    join('node_modules', '@deepseek-ai', 'dsh-web-frontend', 'dist', 'index.html'),
  ]);

  const webAppEntryPath = findFirstExistingFile(candidatePath, [
    join('packages', 'bundle', 'web-app', 'lib', 'index.js'),
    join('node_modules', '@deepseek-ai', 'dsh-web-app', 'lib', 'index.js'),
  ]);

  const nodeModulesDir = findFirstExistingDir(candidatePath, [
    'node_modules',
    join('packages', 'bundle', 'web-app', 'node_modules'),
    join('apps', 'cli', 'node_modules'),
  ]);

  const missing: string[] = [];
  if (!cliEntryPath) missing.push('apps/cli/lib/bin.js');
  if (!frontendIndexPath) missing.push('apps/web/dist/index.html');
  if (!webAppEntryPath) missing.push('@deepseek-ai/dsh-web-app (lib/index.js)');
  if (!nodeModulesDir) missing.push('node_modules');

  if (missing.length > 0) {
    const looksLikeRootOrSource =
      packageName === '@deepseek-ai/dsh-root' ||
      isFile(join(candidatePath, 'apps', 'cli', 'src', 'bin.ts')) ||
      isDirectory(join(candidatePath, 'apps', 'web', 'src')) ||
      isDirectory(join(candidatePath, 'packages', 'bundle', 'web-app', 'src'));

    return {
      valid: false,
      rejection: {
        candidatePath,
        reason: looksLikeRootOrSource ? 'source-only-snapshot' : 'incomplete-or-sdk-only',
        detail: `Missing prebuilt runtime artifacts: ${missing.join(', ')}.`,
      },
    };
  }

  return {
    valid: true,
    distribution: {
      rootDir: candidatePath,
      packageName,
      version: packageVersion,
      commit: candidateCommit,
      tag: candidateTag,
      cliEntryPath: cliEntryPath!,
      frontendIndexPath: frontendIndexPath!,
      webAppEntryPath: webAppEntryPath!,
      nodeModulesDir: nodeModulesDir!,
    },
  };
}

export async function inspectOfficialWebDistribution(
  options?: OfficialWebDistributionOptions,
): Promise<OfficialWebDistributionResult> {
  const expectedCommit = options?.expectedCommit ?? PINNED_DSH_COMMIT;
  const expectedTag = options?.expectedTag ?? PINNED_DSH_TAG;
  const indexDirs = resolveIndexDirs(options);

  const candidatesChecked: string[] = [];
  const rejections: DistributionRejection[] = [];
  const seenCandidates = new Set<string>();

  for (const indexDir of indexDirs) {
    const descriptors = collectCandidatesFromIndexDir(indexDir, candidatesChecked, rejections);
    for (const descriptor of descriptors) {
      if (seenCandidates.has(descriptor.candidatePath)) {
        continue;
      }
      seenCandidates.add(descriptor.candidatePath);
      candidatesChecked.push(descriptor.candidatePath);

      const outcome = evaluateCandidate(descriptor, expectedCommit, expectedTag);
      if (outcome.valid) {
        return {
          available: true,
          expectedCommit,
          expectedTag,
          expectedVersion: PINNED_DSH_VERSION,
          distribution: outcome.distribution,
          candidatesChecked,
          rejections,
          nextRequiredInput: null,
        };
      }
      rejections.push(outcome.rejection);
    }
  }

  return {
    available: false,
    expectedCommit,
    expectedTag,
    expectedVersion: PINNED_DSH_VERSION,
    distribution: null,
    candidatesChecked,
    rejections,
    nextRequiredInput: `Provide a complete prebuilt ${expectedTag} Web distribution matching commit ${expectedCommit} (built apps/cli/lib/bin.js, built frontend dist/index.html, built @deepseek-ai/dsh-web-app, and node_modules) or a verified pnpm@11.28.5 offline artifact directory/tarball via DSH_DISTRIBUTION_INDEX_DIR or options.indexDirs.`,
  };
}
