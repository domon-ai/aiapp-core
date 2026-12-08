#!/usr/bin/env node
/**
 * Deterministic generator for the core-contract handshake document
 * (`/tmp/aiapp-6repo-sync/core-contract-ready.json`) — closes the v24 "no
 * generator" gap.
 *
 * Computed fields (coreHeadSha, staging topology digest, the plugin-layers
 * runtime export surface, package exports) are derived live from the
 * canonical repo: git HEAD, `dist/control/staging-config.js`,
 * `dist/contracts/plugin-layers.js`, and `package.json`. Every descriptive
 * field (layers, integration points, consumers, z2Commits, verification,
 * docs) is templated verbatim from the existing handshake document, so a
 * regeneration differs from its predecessor only in the timestamps, the
 * HEAD sha, and genuinely drifted computed surfaces.
 *
 * The generated document must pass `auditHandshakeNoTmpPaths` (no `/tmp/`
 * worktree paths; only the allowlisted sync/evidence references) before the
 * write lands. Requires `dist/` — run `pnpm run build` first.
 *
 * Usage:
 *   node scripts/write-core-contract-ready.mjs [--out <path>] [--template <path>] [--check]
 *
 * - `--out` (default: /tmp/aiapp-6repo-sync/core-contract-ready.json) is the
 *   write target. `--check` compares the generated document against the
 *   existing target and exits 1 when any field other than the timestamps or
 *   `coreHeadSha` drifted.
 */
import { execFileSync, } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { auditHandshakeNoTmpPaths } from './check-all.mjs';
import { parseSafeJson } from './safe-json.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const DEFAULT_OUT = '/tmp/aiapp-6repo-sync/core-contract-ready.json';
const DEFAULT_TEMPLATE = DEFAULT_OUT;

/** Resolve the canonical (main) checkout of this repository: a worktree's
 * `.git` file points into the main repo's worktrees directory, whose parent
 * layout identifies the primary checkout. Returns `rootDir` itself when it
 * is already the main checkout. */
export function resolveMainRepoRoot(rootDir = REPO_ROOT) {
  const dotGitPath = join(rootDir, '.git');
  try {
    const st = lstatSync(dotGitPath);
    if (st.isSymbolicLink() || !st.isFile()) return rootDir;
  } catch {
    return rootDir;
  }
  const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGitPath, 'utf8'));
  if (!match?.[1]) return rootDir;
  const gitDir = resolve(rootDir, match[1].trim());
  const worktreesDir = dirname(gitDir);
  const dotGitDir = dirname(worktreesDir);
  if (basename(worktreesDir) === 'worktrees' && basename(dotGitDir) === '.git') {
    return dirname(dotGitDir);
  }
  return rootDir;
}

/** HEAD sha of `repoRoot` (the canonical checkout's identity field). */
export function coreHeadShaOf(repoRoot) {
  return execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

/** Split the runtime export surface of `dist/contracts/plugin-layers.js`
 * into its function and constant name lists (types are type-only and stay
 * templated from the existing document). */
export function pluginLayersExports(pluginLayersModule) {
  const names = Object.keys(pluginLayersModule)
    .filter((name) => !name.startsWith('_'))
    .sort();
  return {
    functions: names.filter((name) => typeof pluginLayersModule[name] === 'function'),
    constants: names.filter((name) => typeof pluginLayersModule[name] !== 'function'),
  };
}

/** Assemble the handshake document: the template carries every descriptive
 * field verbatim; the computed fields are overwritten from live inputs. */
export function buildHandshakeDocument(templateDoc, parts) {
  const doc = structuredClone(templateDoc);
  doc.schemaVersion = 1;
  doc.ready = true;
  doc.generatedAt = parts.now;
  doc.updatedAt = parts.now;
  doc.coreHeadSha = parts.coreHeadSha;
  doc.exports = {
    ...doc.exports,
    functions: parts.pluginLayersExports.functions,
    constants: parts.pluginLayersExports.constants,
  };
  doc.packageExports = parts.packageExports;
  doc.stagingTopology = {
    ...doc.stagingTopology,
    artifactPath: '/tmp/aiapp-6repo-sync/staging-topology.json',
    topologyDigest: parts.topologyDigest,
    repoCount: parts.topologyRepoCount,
  };
  return doc;
}

function parseArgs(argv) {
  let out = DEFAULT_OUT;
  let template = DEFAULT_TEMPLATE;
  let check = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out') {
      i += 1;
      out = argv[i] ?? '';
    } else if (arg === '--template') {
      i += 1;
      template = argv[i] ?? '';
    } else if (arg === '--check') {
      check = true;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: node scripts/write-core-contract-ready.mjs [--out <path>] [--template <path>] [--check]\n' +
          '  Regenerates the core-contract handshake from git HEAD, dist/ build products, and\n' +
          '  package.json, templating every descriptive field from the existing document.\n' +
          '  Requires dist/ (run `pnpm run build` first). Validates against the\n' +
          '  auditHandshakeNoTmpPaths gate before writing.\n',
      );
      process.exit(0);
    } else {
      process.stderr.write(`write-core-contract-ready: unknown option ${arg}\n`);
      process.exit(1);
    }
  }
  if (out === '' || template === '') {
    process.stderr.write('write-core-contract-ready: --out and --template require a value\n');
    process.exit(1);
  }
  return { out, template, check };
}

async function main() {
  const { out, template, check } = parseArgs(process.argv.slice(2));
  if (!existsSync(template)) {
    process.stderr.write(
      `write-core-contract-ready: template handshake not found at ${template}\n` +
        'Bootstrap the handshake document once, then this generator refreshes it.\n',
    );
    process.exit(1);
  }
  const pluginLayersPath = resolve(REPO_ROOT, 'dist', 'contracts', 'plugin-layers.js');
  const stagingConfigPath = resolve(REPO_ROOT, 'dist', 'control', 'staging-config.js');
  if (!existsSync(pluginLayersPath) || !existsSync(stagingConfigPath)) {
    process.stderr.write('write-core-contract-ready: dist/ build products missing; run `pnpm run build` first\n');
    process.exit(1);
  }

  const templateDoc = parseSafeJson(readFileSync(template, 'utf8'));
  const coreRepo = resolveMainRepoRoot(REPO_ROOT);
  const coreHeadSha = coreHeadShaOf(coreRepo);
  const pluginLayersModule = await import(pathToFileURL(pluginLayersPath).href);
  const stagingConfig = await import(pathToFileURL(stagingConfigPath).href);
  const artifact = stagingConfig.buildStagingTopologyArtifact();
  const topologyDigest = stagingConfig.computeStagingTopologyDigest(
    stagingConfig.parseStagingTopology(artifact, 'write-core-contract-ready'),
  );
  const topologyRepoCount = Object.keys(stagingConfig.parseStagingTopology(artifact, 'write-core-contract-ready').repos).length;
  const packageExports = Object.keys(parseSafeJson(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')).exports).sort();

  const doc = buildHandshakeDocument(templateDoc, {
    now: new Date().toISOString(),
    coreHeadSha,
    pluginLayersExports: pluginLayersExports(pluginLayersModule),
    packageExports,
    topologyDigest,
    topologyRepoCount,
  });

  const audit = auditHandshakeNoTmpPaths(doc);
  if (audit.violations.length > 0) {
    for (const violation of audit.violations) {
      process.stderr.write(`write-core-contract-ready: forbidden path ${JSON.stringify(violation.token)} at ${violation.jsonPath}\n`);
    }
    process.exit(1);
  }

  if (check && existsSync(out)) {
    const strip = (document) => {
      const { generatedAt: _g, updatedAt: _u, coreHeadSha: _h, ...rest } = document;
      return rest;
    };
    const existing = parseSafeJson(readFileSync(out, 'utf8'));
    if (JSON.stringify(strip(existing)) !== JSON.stringify(strip(doc))) {
      process.stderr.write('write-core-contract-ready: --check found computed-surface drift against the existing document\n');
      process.exit(1);
    }
    process.stdout.write(
      `write-core-contract-ready: --check clean (head ${coreHeadSha.slice(0, 12)}, digest ${topologyDigest.slice(0, 20)}…)\n`,
    );
    return;
  }

  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  process.stdout.write(
    `write-core-contract-ready: wrote ${out} (head ${coreHeadSha.slice(0, 12)}, digest ${topologyDigest.slice(0, 20)}…)\n`,
  );
}

const isDirectCli = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirectCli) {
  main().catch((err) => {
    process.stderr.write(`write-core-contract-ready: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
