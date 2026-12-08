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
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSafeJson } from './safe-json.mjs';

export const APPROVED_EXAMPLES = Object.freeze([
  'examples/react-first-screen',
  'examples/dsh-boot-handoff',
  'examples/dsh-official-composer',
  'examples/official-idle-startup',
]);

export const REQUIRED_PUBLIC_ENTRYPOINTS = Object.freeze({
  react: Object.freeze(['.', './jsx-runtime']),
  'react-dom': Object.freeze(['.', './client']),
  '@deepseek-ai/dsh-client-ui-renderer': Object.freeze(['./client']),
  'use-sync-external-store': Object.freeze(['.', './shim/with-selector']),
  zustand: Object.freeze(['.', './vanilla', './middleware', './shallow']),
  '@types/react': Object.freeze(['.', './jsx-runtime']),
  '@types/react-dom': Object.freeze(['.', './client']),
});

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
  return parseSafeJson(readFileSync(filePath, 'utf8'));
}

function isExistingFile(filePath) {
  try {
    const st = lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function formatEntrypointSpecifier(pkgName, subpath) {
  if (subpath === '.') return pkgName;
  return `${pkgName}/${subpath.replace(/^\.\//, '')}`;
}

function resolveContainedPath(pkgDir, relPath) {
  if (typeof relPath !== 'string' || relPath.trim().length === 0) return null;
  if (relPath.startsWith('/')) return null;
  const candidate = resolve(pkgDir, relPath);
  const rel = relative(pkgDir, candidate);
  if (rel === '..' || rel.startsWith(`..${sep}`)) return null;
  return candidate;
}

function resolveRelativeTarget(pkgDir, relPath, allowExtensionless) {
  const base = resolveContainedPath(pkgDir, relPath);
  if (!base) return null;
  if (isExistingFile(base)) {
    return `./${relative(pkgDir, base).replaceAll('\\', '/')}`;
  }
  if (!allowExtensionless) return null;

  const extensions = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.d.ts'];
  for (const ext of extensions) {
    const withExt = `${base}${ext}`;
    if (isExistingFile(withExt)) {
      return `./${relative(pkgDir, withExt).replaceAll('\\', '/')}`;
    }
  }
  for (const idx of ['index.js', 'index.mjs', 'index.cjs', 'index.ts', 'index.d.ts']) {
    const withIdx = join(base, idx);
    if (isExistingFile(withIdx)) {
      return `./${relative(pkgDir, withIdx).replaceAll('\\', '/')}`;
    }
  }
  return null;
}

function extractExportTarget(exportVal, isTypePkg) {
  if (typeof exportVal === 'string') {
    return exportVal.trim().length > 0 ? exportVal : null;
  }
  if (Array.isArray(exportVal)) {
    for (const item of exportVal) {
      const hit = extractExportTarget(item, isTypePkg);
      if (hit) return hit;
    }
    return null;
  }
  if (exportVal && typeof exportVal === 'object') {
    const keys = Object.keys(exportVal);
    if (isTypePkg) {
      const preferred = ['types', 'default', ...keys.filter((k) => k.startsWith('types@'))];
      for (const k of preferred) {
        if (Object.prototype.hasOwnProperty.call(exportVal, k)) {
          const hit = extractExportTarget(exportVal[k], true);
          if (hit) return hit;
        }
      }
      return null;
    }
    const preferred = ['import', 'module', 'browser', 'default', 'node', 'require', 'source'];
    for (const k of preferred) {
      if (Object.prototype.hasOwnProperty.call(exportVal, k)) {
        const hit = extractExportTarget(exportVal[k], false);
        if (hit) return hit;
      }
    }
    return null;
  }
  return null;
}

function lookupExportsSubpath(exportsField, subpath) {
  if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
    return subpath === '.' ? { exported: true, value: exportsField } : { exported: false };
  }
  if (exportsField && typeof exportsField === 'object') {
    const keys = Object.keys(exportsField);
    const hasSubpathKeys = keys.some((k) => k.startsWith('.'));
    if (!hasSubpathKeys) {
      return subpath === '.' ? { exported: true, value: exportsField } : { exported: false };
    }
    if (Object.prototype.hasOwnProperty.call(exportsField, subpath)) {
      return { exported: true, value: exportsField[subpath] };
    }
    for (const key of keys) {
      const starIdx = key.indexOf('*');
      if (starIdx === -1) continue;
      const prefix = key.slice(0, starIdx);
      const suffix = key.slice(starIdx + 1);
      if (subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= prefix.length + suffix.length) {
        const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
        const rawVal = exportsField[key];
        const substitute = (v) => {
          if (typeof v === 'string') return v.replaceAll('*', matched);
          if (Array.isArray(v)) return v.map(substitute);
          if (v && typeof v === 'object') {
            return Object.fromEntries(Object.entries(v).map(([ck, cv]) => [ck, substitute(cv)]));
          }
          return v;
        };
        return { exported: true, value: substitute(rawVal) };
      }
    }
    return { exported: false };
  }
  return { exported: false };
}

function requiredSubpathsForPackage(pkgName, installedPkg) {
  if (Object.prototype.hasOwnProperty.call(REQUIRED_PUBLIC_ENTRYPOINTS, pkgName)) {
    return REQUIRED_PUBLIC_ENTRYPOINTS[pkgName];
  }
  const exp = installedPkg.exports;
  if (exp && typeof exp === 'object' && !Array.isArray(exp)) {
    const subpathKeys = Object.keys(exp).filter((k) => k.startsWith('.') && k !== './package.json' && !k.includes('*'));
    if (subpathKeys.length > 0 && !subpathKeys.includes('.')) {
      return subpathKeys;
    }
  }
  return ['.'];
}

function verifyPackageEntrypoint(pkgDir, installedPkg, pkgName, subpath) {
  const specifier = formatEntrypointSpecifier(pkgName, subpath);
  const isTypePkg = pkgName.startsWith('@types/');

  if (installedPkg.exports !== undefined && installedPkg.exports !== null) {
    const lookup = lookupExportsSubpath(installedPkg.exports, subpath);
    if (!lookup.exported) {
      return {
        specifier,
        subpath,
        ok: false,
        reason: `public entrypoint "${specifier}" is not exported by ${pkgName}/package.json`,
      };
    }
    const target = extractExportTarget(lookup.value, isTypePkg);
    if (!target) {
      return {
        specifier,
        subpath,
        ok: false,
        reason: `public entrypoint "${specifier}" has no resolvable ${isTypePkg ? 'types' : 'runtime'} target in ${pkgName}/package.json exports`,
      };
    }
    const resolved = resolveRelativeTarget(pkgDir, target, false);
    if (!resolved) {
      return {
        specifier,
        subpath,
        ok: false,
        target,
        reason: `public entrypoint "${specifier}" resolves to missing file "${target}"`,
      };
    }
    return { specifier, subpath, ok: true, resolved };
  }

  if (subpath === '.') {
    const candidates = isTypePkg
      ? [installedPkg.types, installedPkg.typings, 'index.d.ts']
      : [installedPkg.module, installedPkg.main, 'index.js'];
    for (const candidate of candidates) {
      if (typeof candidate !== 'string' || candidate.trim().length === 0) continue;
      const resolved = resolveRelativeTarget(pkgDir, candidate, true);
      if (resolved) {
        return { specifier, subpath, ok: true, resolved };
      }
    }
    return {
      specifier,
      subpath,
      ok: false,
      reason: `public entrypoint "${specifier}" resolves to missing entry file in ${pkgName}`,
    };
  }

  const directResolved = resolveRelativeTarget(pkgDir, subpath, true);
  if (directResolved) {
    return { specifier, subpath, ok: true, resolved: directResolved };
  }
  const subPkgPath = resolveContainedPath(pkgDir, join(subpath, 'package.json'));
  if (subPkgPath && isExistingFile(subPkgPath)) {
    try {
      const subPkg = readJsonFile(subPkgPath);
      const subCandidates = isTypePkg
        ? [subPkg.types, subPkg.typings, 'index.d.ts']
        : [subPkg.module, subPkg.main, 'index.js'];
      for (const candidate of subCandidates) {
        if (typeof candidate !== 'string' || candidate.trim().length === 0) continue;
        const resolved = resolveRelativeTarget(dirname(subPkgPath), candidate, true);
        if (resolved) {
          return {
            specifier,
            subpath,
            ok: true,
            resolved: `./${relative(pkgDir, resolve(dirname(subPkgPath), resolved)).replaceAll('\\', '/')}`,
          };
        }
      }
    } catch {
      return {
        specifier,
        subpath,
        ok: false,
        reason: `public entrypoint "${specifier}" has unreadable subpath package.json`,
      };
    }
  }

  return {
    specifier,
    subpath,
    ok: false,
    reason: `public entrypoint "${specifier}" cannot be resolved in ${pkgName}`,
  };
}

export function verifyLeafDependencies(exampleDir) {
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
    const installedPkgDir = join(nodeModulesDir, ...entry.name.split('/'));
    const installedPkgPath = join(installedPkgDir, 'package.json');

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

    const requiredSubpaths = requiredSubpathsForPackage(entry.name, installedPkg);
    const entrypoints = requiredSubpaths.map((subpath) =>
      verifyPackageEntrypoint(installedPkgDir, installedPkg, entry.name, subpath),
    );
    const missingEntrypoints = entrypoints.filter((ep) => !ep.ok);

    if (missingEntrypoints.length > 0) {
      const detail = {
        ...entry,
        ok: false,
        installedVersion,
        entrypoints,
        missingEntrypoints,
        reason: `unresolved public entrypoint(s): ${missingEntrypoints.map((ep) => ep.reason).join('; ')}`,
      };
      dependencies.push(detail);
      missing.push(detail);
      continue;
    }

    dependencies.push({
      ...entry,
      ok: true,
      installedVersion,
      entrypoints,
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
    cleanReinstallOffline: `rm -rf ${relPath}/node_modules && pnpm --dir ${relPath} install --frozen-lockfile${workspaceFlags} --offline`,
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
    if (typeof relPath !== 'string' || relPath.includes('\0')) {
      results.push({
        example: String(relPath),
        ok: false,
        status: 'invalid_path',
        reason: 'path contains null byte or non-string value',
      });
      continue;
    }
    const exampleDir = resolve(REPO_ROOT, relPath);
    const relCheck = relative(REPO_ROOT, exampleDir);
    if (relCheck === '..' || relCheck.startsWith(`..${sep}`) || relCheck.split(sep).includes('..')) {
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
        const hasBrokenEntrypoints = item.verification.missing.some(
          (m) => Array.isArray(m.missingEntrypoints) && m.missingEntrypoints.length > 0,
        );
        console.error(`[FAIL] ${item.example}: missing/mismatched leaf deps: ${missingList}`);
        console.error(`       First-time (online):  ${item.remediation.firstTimeOnline}`);
        console.error(`       Prewarmed (offline):  ${item.remediation.offlinePrewarmed}`);
        if (hasBrokenEntrypoints) {
          console.error(
            `       Corrupt/partial node_modules? Reinstall cleanly: ${item.remediation.cleanReinstallOffline}`,
          );
        }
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
