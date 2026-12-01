#!/usr/bin/env node
/**
 * Explicit prepare/verify entrypoint for approved isolated first-screen examples.
 *
 * Design invariants:
 * - Operates ONLY on the explicit approved whitelist (never scans arbitrary subpackages).
 * - Reuses the Z10-verified pnpm frozen-lockfile invocation (`--dir <example> install
 *   --frozen-lockfile --ignore-workspace [--offline] [--store-dir <dir>]`).
 * - Creates no separate cache, lockfile, or dependency manager.
 * - Never touches root `package.json` or root `pnpm-lock.yaml` (root stays zero-React).
 * - Never runs implicitly during request handling, dev server startup, or test execution.
 *
 * Usage:
 *   node scripts/prepare-first-screen-examples.mjs                  # First-time frozen install (online)
 *   node scripts/prepare-first-screen-examples.mjs --offline        # Reuse prewarmed pnpm store only
 *   node scripts/prepare-first-screen-examples.mjs --verify         # Check leaf deps only (zero network, no install)
 *   node scripts/prepare-first-screen-examples.mjs --only <path>    # Target a single approved example (repeatable)
 *   node scripts/prepare-first-screen-examples.mjs --store-dir <d>  # Optional pass-through to pnpm --store-dir
 *   node scripts/prepare-first-screen-examples.mjs --json           # Machine-readable JSON output
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const APPROVED_EXAMPLES = Object.freeze([
  'examples/react-first-screen',
  'examples/dsh-boot-handoff',
  'examples/dsh-official-composer',
  'examples/official-idle-startup',
]);

const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), '..');

function printUsage() {
  console.log(`Usage:
  node scripts/prepare-first-screen-examples.mjs [options]

Options:
  --offline           Reuse prewarmed pnpm store only (fails on empty store)
  --verify            Verify leaf dependencies in node_modules only (no network, no install)
  --only <relPath>    Target a specific approved example (repeatable)
  --store-dir <dir>   Pass --store-dir <dir> through to pnpm
  --json              Emit machine-readable JSON summary
  -h, --help          Show this help text

Approved examples (explicit whitelist):
${APPROVED_EXAMPLES.map((p) => `  - ${p}`).join('\n')}`);
}

function normalizeExampleArg(raw) {
  const trimmed = raw.trim().replaceAll('\\', '/');
  const stripped = trimmed.replace(/^\.\//, '').replace(/\/+$/, '');
  if (
    stripped.length === 0 ||
    stripped.startsWith('/') ||
    stripped.split('/').includes('..')
  ) {
    throw new Error(
      `Invalid example path "${raw}". Must be one of the approved paths: ${APPROVED_EXAMPLES.join(', ')}`,
    );
  }
  if (!APPROVED_EXAMPLES.includes(stripped)) {
    throw new Error(
      `Example path "${raw}" is not in the approved whitelist. Allowed: ${APPROVED_EXAMPLES.join(', ')}`,
    );
  }
  return stripped;
}

function parseArgs(argv) {
  const opts = {
    offline: false,
    verify: false,
    json: false,
    help: false,
    storeDir: null,
    only: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--offline') {
      opts.offline = true;
    } else if (arg === '--verify') {
      opts.verify = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--only') {
      const value = argv[++i];
      if (!value) {
        throw new Error('--only requires an approved example path');
      }
      const normalized = normalizeExampleArg(value);
      if (!opts.only.includes(normalized)) {
        opts.only.push(normalized);
      }
    } else if (arg === '--store-dir') {
      const value = argv[++i];
      if (!value) {
        throw new Error('--store-dir requires a directory path');
      }
      opts.storeDir = resolve(value);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (opts.verify && opts.offline) {
    throw new Error('--verify cannot be combined with --offline (--verify never invokes pnpm)');
  }
  if (opts.verify && opts.storeDir !== null) {
    throw new Error('--verify cannot be combined with --store-dir (--verify never invokes pnpm)');
  }

  return opts;
}

function readJsonFile(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function verifyLeafDependencies(exampleDir) {
  const pkgPath = join(exampleDir, 'package.json');
  const pkg = readJsonFile(pkgPath);
  const declaredEntries = [
    ...Object.entries(pkg.dependencies ?? {}).map(([name, spec]) => ({
      name,
      spec: String(spec),
      section: 'dependencies',
    })),
    ...Object.entries(pkg.devDependencies ?? {}).map(([name, spec]) => ({
      name,
      spec: String(spec),
      section: 'devDependencies',
    })),
  ];

  const nodeModulesDir = join(exampleDir, 'node_modules');
  const nodeModulesExists = existsSync(nodeModulesDir);
  const dependencies = [];
  const missing = [];

  for (const entry of declaredEntries) {
    const installedPkgPath = join(
      nodeModulesDir,
      ...entry.name.split('/'),
      'package.json',
    );

    if (entry.spec.startsWith('file:')) {
      const targetRel = entry.spec.slice('file:'.length);
      const targetDir = resolve(exampleDir, targetRel);
      if (!existsSync(targetDir)) {
        const detail = {
          ...entry,
          ok: false,
          reason: `local file dependency target missing: ${targetRel}`,
        };
        dependencies.push(detail);
        missing.push(detail);
        continue;
      }
    }

    if (!existsSync(installedPkgPath)) {
      const detail = {
        ...entry,
        ok: false,
        reason: 'missing in example node_modules',
      };
      dependencies.push(detail);
      missing.push(detail);
      continue;
    }

    let installedPkg;
    try {
      installedPkg = readJsonFile(installedPkgPath);
    } catch (err) {
      const detail = {
        ...entry,
        ok: false,
        reason: `unreadable package.json: ${err instanceof Error ? err.message : String(err)}`,
      };
      dependencies.push(detail);
      missing.push(detail);
      continue;
    }

    const installedVersion =
      typeof installedPkg.version === 'string' ? installedPkg.version : null;

    if (EXACT_SEMVER_RE.test(entry.spec) && installedVersion !== entry.spec) {
      const detail = {
        ...entry,
        ok: false,
        installedVersion,
        reason: `version mismatch (expected ${entry.spec}, found ${installedVersion ?? 'none'})`,
      };
      dependencies.push(detail);
      missing.push(detail);
      continue;
    }

    dependencies.push({
      ...entry,
      ok: true,
      installedVersion,
    });
  }

  return {
    ok: nodeModulesExists && missing.length === 0,
    nodeModulesExists,
    totalDeclared: declaredEntries.length,
    verifiedCount: dependencies.length - missing.length,
    missing,
    dependencies,
  };
}

function runFrozenInstall(exampleDir, relPath, opts) {
  // Leaf packages that carry their own pnpm-workspace.yaml (e.g. the composer example,
  // whose workspace config declares patchedDependencies) MUST be installed WITHOUT
  // --ignore-workspace: pnpm needs the leaf's own workspace config for the frozen
  // lockfile config check to match. Leaf packages without their own workspace file
  // keep --ignore-workspace so pnpm never leaks upward into the repository root.
  const leafOwnsWorkspace = existsSync(resolve(exampleDir, 'pnpm-workspace.yaml'));
  const workspaceFlags = leafOwnsWorkspace ? [] : ['--ignore-workspace'];
  const args = [
    '--dir',
    exampleDir,
    'install',
    '--frozen-lockfile',
    ...workspaceFlags,
  ];
  if (opts.offline) {
    args.push('--offline');
  }
  if (opts.storeDir !== null) {
    args.push('--store-dir', opts.storeDir);
  }

  const startedAt = Date.now();
  const res = spawnSync('pnpm', args, {
    cwd: REPO_ROOT,
    env: process.env,
    encoding: 'utf8',
    timeout: 180_000,
  });
  const durationMs = Date.now() - startedAt;
  const stdout = res.stdout ?? '';
  const stderr = res.stderr ?? '';
  const combined = `${stdout}\n${stderr}`;
  const exitCode = res.status ?? -1;

  let errorCode = null;
  const errMatch = combined.match(/ERR_PNPM_[A-Z0-9_]+/);
  if (errMatch) {
    errorCode = errMatch[0];
  } else if (res.error) {
    errorCode = res.error.code ?? 'SPAWN_ERROR';
  }

  const displayCmd = [
    'pnpm',
    '--dir',
    relPath,
    'install',
    '--frozen-lockfile',
    ...workspaceFlags,
    ...(opts.offline ? ['--offline'] : []),
    ...(opts.storeDir !== null ? ['--store-dir', opts.storeDir] : []),
  ].join(' ');

  return {
    command: displayCmd,
    exitCode,
    durationMs,
    errorCode,
    stdout: stdout.trim(),
    stderr: stderr.trim(),
    spawnError: res.error ? String(res.error) : null,
  };
}

function excerptLines(text, maxLines = 12) {
  if (!text) return '';
  const lines = text.split('\n').filter((line) => line.trim().length > 0);
  return lines.slice(-maxLines).join('\n');
}

function remediationCommands(relPath) {
  const leafOwnsWorkspace = existsSync(resolve(REPO_ROOT, relPath, 'pnpm-workspace.yaml'));
  const workspaceFlags = leafOwnsWorkspace ? '' : ' --ignore-workspace';
  return {
    firstTimeOnline: `node scripts/prepare-first-screen-examples.mjs --only ${relPath}`,
    offlinePrewarmed: `node scripts/prepare-first-screen-examples.mjs --only ${relPath} --offline`,
    rawPnpmOnline: `pnpm --dir ${relPath} install --frozen-lockfile${workspaceFlags}`,
    rawPnpmOffline: `pnpm --dir ${relPath} install --frozen-lockfile${workspaceFlags} --offline`,
  };
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (process.argv.includes('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            error: message,
            approvedExamples: APPROVED_EXAMPLES,
          },
          null,
          2,
        ),
      );
    } else {
      console.error(`[FAIL] ${message}`);
    }
    process.exit(1);
  }

  if (opts.help) {
    printUsage();
    process.exit(0);
  }

  const mode = opts.verify
    ? 'verify'
    : opts.offline
      ? 'prepare-offline'
      : 'prepare-online';
  const explicitSelection = opts.only.length > 0;
  const targets = explicitSelection ? opts.only : [...APPROVED_EXAMPLES];

  const results = [];
  let presentCount = 0;

  for (const relPath of targets) {
    const exampleDir = resolve(REPO_ROOT, relPath);
    const relCheck = relative(REPO_ROOT, exampleDir);
    if (relCheck.startsWith('..') || relCheck.split(sep).includes('..')) {
      results.push({
        example: relPath,
        ok: false,
        status: 'invalid_path',
        reason: 'resolved path escapes repository root',
      });
      continue;
    }

    if (!existsSync(exampleDir)) {
      if (explicitSelection) {
        results.push({
          example: relPath,
          ok: false,
          status: 'missing_example_dir',
          reason: `approved example "${relPath}" is not present in this checkout`,
        });
      } else {
        results.push({
          example: relPath,
          ok: true,
          skipped: true,
          status: 'absent',
          reason: 'not present in this checkout (skipped)',
        });
      }
      continue;
    }

    presentCount += 1;

    const pkgPath = join(exampleDir, 'package.json');
    const lockPath = join(exampleDir, 'pnpm-lock.yaml');
    if (!existsSync(pkgPath) || !existsSync(lockPath)) {
      results.push({
        example: relPath,
        ok: false,
        status: 'missing_manifest_or_lockfile',
        reason: `expected both package.json and pnpm-lock.yaml under ${relPath}`,
      });
      continue;
    }

    if (opts.verify) {
      const check = verifyLeafDependencies(exampleDir);
      results.push({
        example: relPath,
        ok: check.ok,
        status: check.ok ? 'verified' : 'missing_deps',
        verification: check,
        ...(check.ok ? {} : { remediation: remediationCommands(relPath) }),
      });
      continue;
    }

    const install = runFrozenInstall(exampleDir, relPath, opts);
    if (install.exitCode !== 0) {
      results.push({
        example: relPath,
        ok: false,
        status: 'install_failed',
        install: {
          command: install.command,
          exitCode: install.exitCode,
          durationMs: install.durationMs,
          errorCode: install.errorCode,
          excerpt: excerptLines(install.stderr || install.stdout),
          ...(install.spawnError ? { spawnError: install.spawnError } : {}),
        },
        remediation: remediationCommands(relPath),
      });
      continue;
    }

    const postCheck = verifyLeafDependencies(exampleDir);
    results.push({
      example: relPath,
      ok: postCheck.ok,
      status: postCheck.ok ? 'prepared' : 'post_install_verify_failed',
      install: {
        command: install.command,
        exitCode: install.exitCode,
        durationMs: install.durationMs,
      },
      verification: postCheck,
    });
  }

  let overallOk = results.every((r) => r.ok);
  let globalError = null;
  if (overallOk && presentCount === 0) {
    overallOk = false;
    globalError = 'No approved first-screen example directories are present in this checkout.';
  }

  const report = {
    ok: overallOk,
    mode,
    repoRoot: REPO_ROOT,
    approvedExamples: APPROVED_EXAMPLES,
    ...(opts.storeDir !== null ? { storeDir: opts.storeDir } : {}),
    ...(globalError ? { error: globalError } : {}),
    results,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const item of results) {
      if (item.status === 'absent') {
        console.log(`[SKIP] ${item.example}: ${item.reason}`);
      } else if (item.status === 'verified') {
        console.log(
          `[OK]   ${item.example}: verified (${item.verification.verifiedCount}/${item.verification.totalDeclared} leaf deps present)`,
        );
      } else if (item.status === 'prepared') {
        console.log(
          `[OK]   ${item.example}: prepared via ${opts.offline ? 'offline store' : 'frozen install'} (${item.install.durationMs}ms, ${item.verification.verifiedCount}/${item.verification.totalDeclared} leaf deps verified)`,
        );
      } else if (item.status === 'missing_deps') {
        const missingList = item.verification.missing
          .map((m) => `${m.name}@${m.spec} (${m.reason})`)
          .join(', ');
        console.error(`[FAIL] ${item.example}: missing/mismatched leaf deps: ${missingList}`);
        console.error(`       First-time (online):  ${item.remediation.firstTimeOnline}`);
        console.error(`       Prewarmed (offline):  ${item.remediation.offlinePrewarmed}`);
      } else if (item.status === 'install_failed') {
        console.error(
          `[FAIL] ${item.example}: pnpm exited ${item.install.exitCode}${item.install.errorCode ? ` (${item.install.errorCode})` : ''}`,
        );
        if (item.install.excerpt) {
          console.error(item.install.excerpt);
        }
        if (opts.offline && item.install.errorCode === 'ERR_PNPM_NO_OFFLINE_TARBALL') {
          console.error(
            `       Hint: pnpm store is empty for this example. Run once without --offline: ${item.remediation.firstTimeOnline}`,
          );
        }
      } else {
        console.error(`[FAIL] ${item.example}: ${item.reason ?? item.status}`);
      }
    }
    if (globalError) {
      console.error(`[FAIL] ${globalError}`);
    }
  }

  process.exit(overallOk ? 0 : 1);
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(SCRIPT_PATH);

if (isMain) {
  main();
}
