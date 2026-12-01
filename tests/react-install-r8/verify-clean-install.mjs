#!/usr/bin/env node
/**
 * Lightweight clean-machine install verification for examples/react-first-screen.
 *
 * Requires public npm registry connectivity for Step 2 (cold install) and Step 3 (offline re-run).
 * Marker: @requires-registry (skips Steps 2-3 with explanation when public registry is unreachable).
 *
 * Usage:
 *   node tests/react-install-r8/verify-clean-install.mjs [--json]
 *
 * Environment flags:
 *   AIAPP_SKIP_REGISTRY=1   Force skipping registry-dependent Steps 2-3 (useful for offline CI check).
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REGISTRY_URL = 'https://registry.npmjs.org';
const REGISTRY_PROBE_URL = `${REGISTRY_URL}/react`;
const REGISTRY_PROBE_TIMEOUT_MS = 5000;

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..', '..');
const exampleDir = join(repoRoot, 'examples', 'react-first-screen');
const jsonOutput = process.argv.includes('--json');

function buildIsolatedEnv(sandboxRoot, extra = {}) {
  const homeDir = join(sandboxRoot, 'home');
  return {
    PATH: process.env.PATH ?? '',
    HOME: homeDir,
    XDG_CACHE_HOME: join(sandboxRoot, 'xdg-cache'),
    XDG_DATA_HOME: join(sandboxRoot, 'xdg-data'),
    XDG_STATE_HOME: join(sandboxRoot, 'xdg-state'),
    XDG_CONFIG_HOME: join(sandboxRoot, 'xdg-config'),
    npm_config_userconfig: join(homeDir, '.npmrc'),
    npm_config_globalconfig: join(sandboxRoot, 'nonexistent-global-npmrc'),
    ...extra,
  };
}

function runPnpm(projectDir, storeDir, extraArgs, env) {
  const args = [
    '--dir',
    projectDir,
    'install',
    '--frozen-lockfile',
    '--ignore-workspace',
    ...extraArgs,
    '--store-dir',
    storeDir,
  ];
  const startedAt = Date.now();
  const res = spawnSync('pnpm', args, {
    env,
    encoding: 'utf8',
    timeout: 120_000,
  });
  return {
    cmd: ['pnpm', ...args].join(' '),
    exitCode: res.status ?? -1,
    signal: res.signal ?? null,
    durationMs: Date.now() - startedAt,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    error: res.error ? String(res.error) : null,
  };
}

async function probePublicRegistry() {
  if (process.env.AIAPP_SKIP_REGISTRY === '1') {
    return { reachable: false, reason: 'forced skip via AIAPP_SKIP_REGISTRY=1' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REGISTRY_PROBE_TIMEOUT_MS);
  try {
    const resp = await fetch(REGISTRY_PROBE_URL, {
      method: 'HEAD',
      signal: controller.signal,
    });
    return {
      reachable: resp.ok,
      status: resp.status,
      reason: resp.ok ? `HTTP ${resp.status} from ${REGISTRY_PROBE_URL}` : `HTTP ${resp.status}`,
    };
  } catch (err) {
    return {
      reachable: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

function readInstalledVersion(projectDir, pkgName) {
  const pkgPath = join(projectDir, 'node_modules', pkgName, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  return pkg.version;
}

async function main() {
  const examplePkg = JSON.parse(readFileSync(join(exampleDir, 'package.json'), 'utf8'));
  const expectedReact = examplePkg.dependencies?.react;
  const expectedReactDom = examplePkg.dependencies?.['react-dom'];

  const sandboxRoot = mkdtempSync(join(tmpdir(), 'aiapp-react-install-r8-'));
  const projectDir = join(sandboxRoot, 'project');
  const storeDir = join(sandboxRoot, 'store');

  for (const sub of ['home', 'xdg-cache', 'xdg-data', 'xdg-state', 'xdg-config', 'store', 'project']) {
    mkdirSync(join(sandboxRoot, sub), { recursive: true });
  }
  copyFileSync(join(exampleDir, 'package.json'), join(projectDir, 'package.json'));
  copyFileSync(join(exampleDir, 'pnpm-lock.yaml'), join(projectDir, 'pnpm-lock.yaml'));

  const isolatedEnv = buildIsolatedEnv(sandboxRoot);

  const report = {
    requiresRegistry: true,
    registry: REGISTRY_URL,
    coldInstallStatus: 'unverified',
    steps: {},
  };

  try {
    // Step 1: Empty store + --offline boundary (must fail with non-zero exit code & ERR_PNPM_NO_OFFLINE_TARBALL)
    const step1 = runPnpm(projectDir, storeDir, ['--offline'], isolatedEnv);
    const step1Combined = `${step1.stdout}\n${step1.stderr}`;
    const step1Passed =
      step1.exitCode !== 0 && step1Combined.includes('ERR_PNPM_NO_OFFLINE_TARBALL');
    report.steps.emptyStoreOfflineBoundary = {
      passed: step1Passed,
      exitCode: step1.exitCode,
      durationMs: step1.durationMs,
      hasNoOfflineTarballError: step1Combined.includes('ERR_PNPM_NO_OFFLINE_TARBALL'),
    };
    if (!step1Passed) {
      throw new Error(
        `Step 1 failed: expected non-zero exit with ERR_PNPM_NO_OFFLINE_TARBALL, got exitCode=${step1.exitCode}\n${step1Combined}`,
      );
    }

    // Check public registry before Step 2 (cold install) & Step 3 (offline re-run)
    const probe = await probePublicRegistry();
    report.registryProbe = probe;
    if (!probe.reachable) {
      report.coldInstallStatus = 'cold_install_unverified_registry_unavailable';
      report.steps.coldFrozenInstall = {
        skipped: true,
        reason: `public registry unavailable (${probe.reason})`,
      };
      report.steps.populatedStoreOfflineRerun = {
        skipped: true,
        reason: 'skipped because cold install did not populate store',
      };
      if (jsonOutput) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(
          `[PASS] Step 1 (empty store --offline boundary): exit=${step1.exitCode} (ERR_PNPM_NO_OFFLINE_TARBALL)`,
        );
        console.log(
          `[SKIP] Step 2 (cold frozen install) & Step 3 (offline re-run): public registry unavailable (${probe.reason}). Cold install NOT verified.`,
        );
      }
      return;
    }

    // Step 2: Cold frozen install into empty store from public registry (no user .npmrc)
    rmSync(join(projectDir, 'node_modules'), { recursive: true, force: true });
    const step2 = runPnpm(projectDir, storeDir, [], isolatedEnv);
    const step2React = step2.exitCode === 0 ? readInstalledVersion(projectDir, 'react') : null;
    const step2ReactDom =
      step2.exitCode === 0 ? readInstalledVersion(projectDir, 'react-dom') : null;
    const step2Passed =
      step2.exitCode === 0 &&
      step2React === expectedReact &&
      step2ReactDom === expectedReactDom;
    report.steps.coldFrozenInstall = {
      passed: step2Passed,
      exitCode: step2.exitCode,
      durationMs: step2.durationMs,
      installed: { react: step2React, 'react-dom': step2ReactDom },
    };
    if (!step2Passed) {
      throw new Error(
        `Step 2 failed: exitCode=${step2.exitCode}, installed=${JSON.stringify({ react: step2React, 'react-dom': step2ReactDom })}\n${step2.stdout}\n${step2.stderr}`,
      );
    }

    // Step 3: Remove node_modules and verify --offline succeeds against the same populated store
    rmSync(join(projectDir, 'node_modules'), { recursive: true, force: true });
    const step3 = runPnpm(projectDir, storeDir, ['--offline'], isolatedEnv);
    const step3React = step3.exitCode === 0 ? readInstalledVersion(projectDir, 'react') : null;
    const step3ReactDom =
      step3.exitCode === 0 ? readInstalledVersion(projectDir, 'react-dom') : null;
    const step3Passed =
      step3.exitCode === 0 &&
      step3React === expectedReact &&
      step3ReactDom === expectedReactDom;
    report.steps.populatedStoreOfflineRerun = {
      passed: step3Passed,
      exitCode: step3.exitCode,
      durationMs: step3.durationMs,
      installed: { react: step3React, 'react-dom': step3ReactDom },
    };
    if (!step3Passed) {
      throw new Error(
        `Step 3 failed: exitCode=${step3.exitCode}, installed=${JSON.stringify({ react: step3React, 'react-dom': step3ReactDom })}\n${step3.stdout}\n${step3.stderr}`,
      );
    }

    report.coldInstallStatus = 'cold_install_and_offline_rerun_verified';

    if (jsonOutput) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `[PASS] Step 1 (empty store --offline boundary): exit=${step1.exitCode} (ERR_PNPM_NO_OFFLINE_TARBALL)`,
      );
      console.log(
        `[PASS] Step 2 (cold frozen install via public registry): exit=${step2.exitCode}, react=${step2React}, react-dom=${step2ReactDom} (${step2.durationMs}ms)`,
      );
      console.log(
        `[PASS] Step 3 (populated store --offline re-run): exit=${step3.exitCode}, react=${step3React}, react-dom=${step3ReactDom} (${step3.durationMs}ms)`,
      );
    }
  } finally {
    rmSync(sandboxRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`[FAIL] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
