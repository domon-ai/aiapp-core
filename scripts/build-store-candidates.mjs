// Build immutable store publish candidates (v1 / v2) from examples/hello.
// Usage: pnpm exec tsx scripts/build-store-candidates.mjs [--label v1|v2] --out <dir> [--json]
//
// Admission boundary:
// - Does NOT accept arbitrary source paths, app declarations, plugin dirs, or domains.
// - Only accepts --label (v1 | v2; default: both), --out <dir>, and --json.
// - Always builds from repo-pinned examples/hello with fixed loopback origins.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../src/build/index.js';
import { stableJsonStringify } from '../src/build/repro-json.js';
import { digestOfJson } from '../src/contracts/index.js';
import { verifyLockArtifacts, verifyWorkDirArtifacts } from '../src/control/index.js';
import { parseSafeJson } from './safe-json.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HELLO_APP_JSON = join(REPO_ROOT, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'hello', 'plugin');

const ALLOWED_LABELS = new Set(['v1', 'v2']);
const ALLOWED_ORIGINS = Object.freeze(['http://127.0.0.1:8801', 'http://127.0.0.1:8802']);
const DEFAULT_ENTRY_ORIGIN = ALLOWED_ORIGINS[0];

const V2_SHELL_FROM = '<title>Hello — aiapp-core</title>';
const V2_SHELL_TO = '<title>Hello v2 — aiapp-core</title>';

function parseArgs(argv) {
  let label = null;
  let outDir = null;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--label') {
      const value = argv[++i];
      if (!value || !ALLOWED_LABELS.has(value)) {
        throw new Error(`--label must be one of: v1, v2 (got ${String(value)})`);
      }
      label = value;
    } else if (arg === '--out') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) {
        throw new Error('--out expects a target directory path');
      }
      outDir = resolve(value);
    } else if (arg === '--json') {
      json = true;
    } else {
      throw new Error(`disallowed argument: ${arg} (only --label v1|v2, --out <dir>, --json are permitted)`);
    }
  }

  return {
    labels: label ? [label] : ['v1', 'v2'],
    outDir,
    json,
  };
}

async function buildCandidate(versionLabel, targetWorkDir) {
  const scratchRoot = mkdtempSync(join(tmpdir(), `aiapp-store-cand-${versionLabel}-`));
  try {
    const stagedAppJsonPath = join(scratchRoot, 'app.json');
    const stagedPluginDir = join(scratchRoot, 'plugin');
    const stagedWorkDir = join(scratchRoot, 'work');

    // Stage examples/hello/app.json with fixed loopback origins.
    const appDecl = parseSafeJson(readFileSync(HELLO_APP_JSON, 'utf8'));
    appDecl.domains = [...ALLOWED_ORIGINS];
    writeFileSync(stagedAppJsonPath, `${stableJsonStringify(appDecl)}\n`, 'utf8');

    // Stage examples/hello/plugin without touching repo source files.
    cpSync(HELLO_PLUGIN_DIR, stagedPluginDir, { recursive: true });
    let diffFromV1 = 'baseline examples/hello with pinned loopback origins';
    if (versionLabel === 'v2') {
      const shellPath = join(stagedPluginDir, 'shell.html');
      const shellSrc = readFileSync(shellPath, 'utf8');
      if (!shellSrc.includes(V2_SHELL_FROM)) {
        throw new Error(`expected marker ${V2_SHELL_FROM} not found in staged shell.html`);
      }
      writeFileSync(shellPath, shellSrc.replace(V2_SHELL_FROM, V2_SHELL_TO), 'utf8');
      diffFromV1 = `shell.html title changed: "${V2_SHELL_FROM}" -> "${V2_SHELL_TO}"`;
    }

    const built = await buildApp({
      appJsonPath: stagedAppJsonPath,
      workDir: stagedWorkDir,
      pluginDirs: { 'hello-plugin': stagedPluginDir },
    });

    // Copy immutable output (lock.json + artifacts/) to targetWorkDir.
    rmSync(targetWorkDir, { recursive: true, force: true });
    mkdirSync(targetWorkDir, { recursive: true });
    cpSync(join(stagedWorkDir, 'lock.json'), join(targetWorkDir, 'lock.json'));
    cpSync(join(stagedWorkDir, 'artifacts'), join(targetWorkDir, 'artifacts'), { recursive: true });

    // Self-verify using control-plane verifiers.
    let verification;
    try {
      const verifiedLock = verifyWorkDirArtifacts(targetWorkDir);
      verifyLockArtifacts(targetWorkDir, verifiedLock);
      const recomputedDigest = digestOfJson(verifiedLock);
      if (recomputedDigest !== built.releaseId) {
        throw new Error(`recomputed lock digest ${recomputedDigest} !== built releaseId ${built.releaseId}`);
      }
      verification = {
        status: 'pass',
        verifiedWith: ['verifyWorkDirArtifacts', 'verifyLockArtifacts'],
        artifactCount: verifiedLock.artifacts.length,
        artifacts: verifiedLock.artifacts.map((a) => ({
          role: a.role,
          digest: a.digest,
          mediaType: a.mediaType,
          byteSize: a.byteSize,
        })),
      };
    } catch (err) {
      verification = {
        status: 'fail',
        verifiedWith: ['verifyWorkDirArtifacts', 'verifyLockArtifacts'],
        error: err instanceof Error ? err.message : String(err),
        artifacts: [],
      };
    }

    return {
      versionLabel,
      appId: built.lock.app.id,
      environment: built.lock.app.environment,
      releaseId: built.releaseId,
      lockDigest: built.releaseId,
      workDir: targetWorkDir,
      kernelVersion: built.lock.kernel.version,
      entryOrigin: DEFAULT_ENTRY_ORIGIN,
      allowedOrigins: [...ALLOWED_ORIGINS],
      diffFromV1,
      verification,
    };
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
}

async function main() {
  const { labels, outDir, json } = parseArgs(process.argv.slice(2));
  const resolvedOut = outDir ?? mkdtempSync(join(tmpdir(), 'aiapp-store-candidates-out-'));
  mkdirSync(resolvedOut, { recursive: true });

  const candidates = [];
  for (const versionLabel of labels) {
    const candidateDir = join(resolvedOut, versionLabel);
    const entry = await buildCandidate(versionLabel, candidateDir);
    candidates.push(entry);
  }

  const allPassed = candidates.every((c) => c.verification.status === 'pass');
  const manifest = {
    schema: 'store-candidates.v1',
    appId: candidates[0]?.appId ?? 'hello',
    environment: candidates[0]?.environment ?? 'local',
    allowedOrigins: [...ALLOWED_ORIGINS],
    defaultEntryOrigin: DEFAULT_ENTRY_ORIGIN,
    allVerified: allPassed,
    candidates,
  };

  if (json) {
    process.stdout.write(`${stableJsonStringify(manifest)}\n`);
  } else {
    for (const c of candidates) {
      console.log(`[${c.versionLabel}] releaseId=${c.releaseId} kernel=${c.kernelVersion} verify=${c.verification.status} workDir=${c.workDir}`);
    }
  }

  if (!allPassed) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`build-store-candidates failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
