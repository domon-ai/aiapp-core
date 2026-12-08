#!/usr/bin/env node
/**
 * Lightweight verification for scripts/prepare-first-screen-examples.mjs (no browser, no Playwright).
 *
 * Verifies:
 * 1. Root package.json & pnpm-lock.yaml remain zero-React.
 * 2. Approved-path whitelist rejects arbitrary subpackages & traversal paths, and rejects conflicting flags.
 * 3. --verify before prepare fails with zero network access and does not create node_modules.
 * 4. --offline against an empty temp store fails with ERR_PNPM_NO_OFFLINE_TARBALL.
 * 5. First-time frozen install (online) -> --verify (unreachable registry) -> prewarmed --offline reuse
 *    (unreachable registry), verifying leaf dependencies in example node_modules.
 *    (Skips step 5 honestly when AIAPP_SKIP_REGISTRY=1 or public registry is unreachable.)
 * 6. Generic whitelist & file:+semver leaf-dependency verification contract for examples/dsh-boot-handoff
 *    inside an isolated temp sandbox (clearly marked as schema/interface check, not real A02 cold install).
 *
 * Usage:
 *   node tests/example-prep-r8/verify-example-prep.mjs [--json]
 *
 * Environment:
 *   AIAPP_SKIP_REGISTRY=1   Skip online cold-install / offline-reuse step with explicit unverified note.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REGISTRY_PROBE_URL = 'https://registry.npmjs.org/react';
const REGISTRY_PROBE_TIMEOUT_MS = 5000;

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..', '..');
const prepScriptSrc = join(repoRoot, 'scripts', 'prepare-first-screen-examples.mjs');
const safeJsonSrc = join(repoRoot, 'scripts', 'safe-json.mjs');
const reactExampleSrc = join(repoRoot, 'examples', 'react-first-screen');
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

function runPrepScript(sandboxRepo, args, env) {
  const scriptPath = join(sandboxRepo, 'scripts', 'prepare-first-screen-examples.mjs');
  const startedAt = Date.now();
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: sandboxRepo,
    env,
    encoding: 'utf8',
    timeout: 180_000,
  });
  let parsed = null;
  if (args.includes('--json') && (res.stdout ?? '').trim().length > 0) {
    parsed = JSON.parse(res.stdout);
  }
  return {
    exitCode: res.status ?? -1,
    durationMs: Date.now() - startedAt,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    json: parsed,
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

function checkRootZeroReact() {
  const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const allRootDeps = {
    ...(rootPkg.dependencies ?? {}),
    ...(rootPkg.devDependencies ?? {}),
    ...(rootPkg.optionalDependencies ?? {}),
    ...(rootPkg.peerDependencies ?? {}),
  };
  const reactDepsInPkg = Object.keys(allRootDeps).filter(
    (name) => name === 'react' || name === 'react-dom' || name.startsWith('@types/react'),
  );
  const rootLockText = readFileSync(join(repoRoot, 'pnpm-lock.yaml'), 'utf8');
  const hasReactInLock = /^\s+['"]?(react|react-dom)(?:@|:)/m.test(rootLockText);

  assert.deepEqual(reactDepsInPkg, [], `root package.json must not depend on react: ${reactDepsInPkg.join(', ')}`);
  assert.equal(hasReactInLock, false, 'root pnpm-lock.yaml must not contain react/react-dom');

  return { passed: true, reactDepsInPkg, hasReactInLock };
}

async function main() {
  const sandboxRoot = mkdtempSync(join(tmpdir(), 'aiapp-example-prep-r8-'));
  const sandboxRepo = join(sandboxRoot, 'repo');
  const storeDir = join(sandboxRoot, 'store');

  for (const dir of [
    join(sandboxRoot, 'home'),
    join(sandboxRoot, 'xdg-cache'),
    join(sandboxRoot, 'xdg-data'),
    join(sandboxRoot, 'xdg-state'),
    join(sandboxRoot, 'xdg-config'),
    storeDir,
    join(sandboxRepo, 'scripts'),
    join(sandboxRepo, 'examples', 'react-first-screen'),
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  copyFileSync(
    prepScriptSrc,
    join(sandboxRepo, 'scripts', 'prepare-first-screen-examples.mjs'),
  );
  copyFileSync(
    safeJsonSrc,
    join(sandboxRepo, 'scripts', 'safe-json.mjs'),
  );
  copyFileSync(
    join(reactExampleSrc, 'package.json'),
    join(sandboxRepo, 'examples', 'react-first-screen', 'package.json'),
  );
  copyFileSync(
    join(reactExampleSrc, 'pnpm-lock.yaml'),
    join(sandboxRepo, 'examples', 'react-first-screen', 'pnpm-lock.yaml'),
  );

  const isolatedEnv = buildIsolatedEnv(sandboxRoot);
  const unreachableEnv = buildIsolatedEnv(sandboxRoot, {
    npm_config_registry: 'http://127.0.0.1:1',
  });

  const report = {
    playwrightDependency: false,
    browserLaunched: false,
    checks: {},
  };

  try {
    // 1. Root zero-React guard
    report.checks.rootZeroReact = checkRootZeroReact();

    // 2. Whitelist & flag validation
    const rejectArbitrary = runPrepScript(
      sandboxRepo,
      ['--only', 'examples/hello', '--json'],
      unreachableEnv,
    );
    assert.equal(rejectArbitrary.exitCode, 1);
    assert.equal(rejectArbitrary.json?.ok, false);
    assert.match(rejectArbitrary.json?.error ?? '', /whitelist/i);

    const rejectTraversal = runPrepScript(
      sandboxRepo,
      ['--only', '../outside', '--json'],
      unreachableEnv,
    );
    assert.equal(rejectTraversal.exitCode, 1);
    assert.equal(rejectTraversal.json?.ok, false);

    const rejectConflict = runPrepScript(
      sandboxRepo,
      ['--verify', '--offline', '--json'],
      unreachableEnv,
    );
    assert.equal(rejectConflict.exitCode, 1);
    assert.equal(rejectConflict.json?.ok, false);
    assert.match(
      typeof rejectConflict.json?.error === 'string' ? rejectConflict.json.error : '',
      /--verify cannot be combined with --offline/,
    );

    const rejectExplicitAbsent = runPrepScript(
      sandboxRepo,
      ['--only', 'examples/dsh-boot-handoff', '--verify', '--json'],
      unreachableEnv,
    );
    assert.equal(rejectExplicitAbsent.exitCode, 1);
    assert.equal(rejectExplicitAbsent.json?.results?.[0]?.status, 'missing_example_dir');

    report.checks.whitelistAndFlags = {
      passed: true,
      arbitraryRejectedExit: rejectArbitrary.exitCode,
      traversalRejectedExit: rejectTraversal.exitCode,
      conflictRejectedExit: rejectConflict.exitCode,
      explicitAbsentExit: rejectExplicitAbsent.exitCode,
    };

    // 3. --verify before prepare (zero network, no side effects)
    const verifyBefore = runPrepScript(sandboxRepo, ['--verify', '--json'], unreachableEnv);
    assert.equal(verifyBefore.exitCode, 1);
    assert.equal(verifyBefore.json?.ok, false);
    const reactBefore = verifyBefore.json?.results?.find(
      (r) => r.example === 'examples/react-first-screen',
    );
    const dshBefore = verifyBefore.json?.results?.find(
      (r) => r.example === 'examples/dsh-boot-handoff',
    );
    assert.equal(reactBefore?.status, 'missing_deps');
    assert.deepEqual(
      reactBefore?.verification?.missing?.map((m) => m.name).sort(),
      ['react', 'react-dom'],
    );
    assert.equal(dshBefore?.status, 'absent');
    assert.equal(
      existsSync(join(sandboxRepo, 'examples', 'react-first-screen', 'node_modules')),
      false,
      '--verify must never create node_modules',
    );

    report.checks.verifyBeforePrepare = {
      passed: true,
      exitCode: verifyBefore.exitCode,
      missingDeps: reactBefore.verification.missing.map((m) => `${m.name}@${m.spec}`),
      absentWhitelistedSkipped: dshBefore.status === 'absent',
    };

    // 4. Empty store --offline boundary
    const emptyOffline = runPrepScript(
      sandboxRepo,
      ['--only', 'examples/react-first-screen', '--offline', '--store-dir', storeDir, '--json'],
      isolatedEnv,
    );
    assert.equal(emptyOffline.exitCode, 1);
    assert.equal(
      emptyOffline.json?.results?.[0]?.install?.errorCode,
      'ERR_PNPM_NO_OFFLINE_TARBALL',
    );
    report.checks.emptyStoreOfflineBoundary = {
      passed: true,
      exitCode: emptyOffline.exitCode,
      errorCode: emptyOffline.json.results[0].install.errorCode,
    };

    // 5. First-time frozen install -> --verify -> prewarmed --offline reuse
    const probe = await probePublicRegistry();
    report.registryProbe = probe;
    if (!probe.reachable) {
      report.checks.prepareOnlineAndOfflineReuse = {
        skipped: true,
        reason: `public registry unavailable (${probe.reason}); cold prepare NOT verified`,
      };
    } else {
      rmSync(join(sandboxRepo, 'examples', 'react-first-screen', 'node_modules'), {
        recursive: true,
        force: true,
      });

      const onlinePrep = runPrepScript(
        sandboxRepo,
        ['--only', 'examples/react-first-screen', '--store-dir', storeDir, '--json'],
        isolatedEnv,
      );
      assert.equal(
        onlinePrep.exitCode,
        0,
        `online prepare failed:\n${onlinePrep.stdout}\n${onlinePrep.stderr}`,
      );
      assert.equal(onlinePrep.json?.ok, true);
      assert.equal(onlinePrep.json?.results?.[0]?.status, 'prepared');
      assert.equal(onlinePrep.json?.results?.[0]?.verification?.verifiedCount, 2);

      // Verify after prepare with unreachable registry (proves zero network)
      const verifyAfterOnline = runPrepScript(sandboxRepo, ['--verify', '--json'], unreachableEnv);
      assert.equal(verifyAfterOnline.exitCode, 0);
      assert.equal(verifyAfterOnline.json?.ok, true);
      const reactAfterOnline = verifyAfterOnline.json?.results?.find(
        (r) => r.example === 'examples/react-first-screen',
      );
      assert.equal(reactAfterOnline?.status, 'verified');

      // Remove node_modules and test prewarmed --offline reuse with unreachable registry
      rmSync(join(sandboxRepo, 'examples', 'react-first-screen', 'node_modules'), {
        recursive: true,
        force: true,
      });
      const offlineReuse = runPrepScript(
        sandboxRepo,
        ['--only', 'examples/react-first-screen', '--offline', '--store-dir', storeDir, '--json'],
        unreachableEnv,
      );
      assert.equal(
        offlineReuse.exitCode,
        0,
        `prewarmed --offline failed:\n${offlineReuse.stdout}\n${offlineReuse.stderr}`,
      );
      assert.equal(offlineReuse.json?.ok, true);
      assert.equal(offlineReuse.json?.results?.[0]?.status, 'prepared');

      const verifyAfterOffline = runPrepScript(
        sandboxRepo,
        ['--only', 'examples/react-first-screen', '--verify', '--json'],
        unreachableEnv,
      );
      assert.equal(verifyAfterOffline.exitCode, 0);
      assert.equal(verifyAfterOffline.json?.ok, true);

      report.checks.prepareOnlineAndOfflineReuse = {
        passed: true,
        onlinePrepareExit: onlinePrep.exitCode,
        onlineDurationMs: onlinePrep.json.results[0].install.durationMs,
        verifyAfterOnlineExit: verifyAfterOnline.exitCode,
        offlineReuseExit: offlineReuse.exitCode,
        offlineDurationMs: offlineReuse.json.results[0].install.durationMs,
        verifyAfterOfflineExit: verifyAfterOffline.exitCode,
        verifiedLeafDeps: verifyAfterOffline.json.results[0].verification.dependencies.map(
          (d) => `${d.name}@${d.installedVersion}`,
        ),
      };
    }

    // 6. Generic file: + semver leaf-dep verification contract for examples/dsh-boot-handoff (sandbox only)
    const dshDir = join(sandboxRepo, 'examples', 'dsh-boot-handoff');
    mkdirSync(join(dshDir, 'upstream', 'cordis'), { recursive: true });
    writeFileSync(
      join(dshDir, 'upstream', 'cordis', 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/cordis', version: '0.0.0-stub' }, null, 2),
      'utf8',
    );
    writeFileSync(
      join(dshDir, 'package.json'),
      JSON.stringify(
        {
          name: 'aiapp-example-dsh-boot-handoff',
          private: true,
          dependencies: {
            '@deepseek-ai/cordis': 'file:./upstream/cordis',
            react: '19.3.1',
          },
          devDependencies: {
            '@types/react': '19.2.18',
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    writeFileSync(join(dshDir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n", 'utf8');

    const dshVerifyMissing = runPrepScript(
      sandboxRepo,
      ['--only', 'examples/dsh-boot-handoff', '--verify', '--json'],
      unreachableEnv,
    );
    assert.equal(dshVerifyMissing.exitCode, 1);
    assert.equal(dshVerifyMissing.json?.results?.[0]?.status, 'missing_deps');

    mkdirSync(join(dshDir, 'node_modules', '@deepseek-ai', 'cordis'), { recursive: true });
    mkdirSync(join(dshDir, 'node_modules', 'react'), { recursive: true });
    mkdirSync(join(dshDir, 'node_modules', '@types', 'react'), { recursive: true });
    writeFileSync(
      join(dshDir, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/cordis', version: '0.0.0-stub', exports: { '.': './index.js' } }),
      'utf8',
    );
    writeFileSync(
      join(dshDir, 'node_modules', 'react', 'package.json'),
      JSON.stringify({
        name: 'react',
        version: '19.3.1',
        exports: { '.': './index.js', './jsx-runtime': './jsx-runtime.js' },
      }),
      'utf8',
    );
    writeFileSync(
      join(dshDir, 'node_modules', '@types', 'react', 'package.json'),
      JSON.stringify({
        name: '@types/react',
        version: '19.2.18',
        types: 'index.d.ts',
        exports: { '.': { types: './index.d.ts' }, './jsx-runtime': { types: './jsx-runtime.d.ts' } },
      }),
      'utf8',
    );

    const dshVerifyManifestOnly = runPrepScript(
      sandboxRepo,
      ['--only', 'examples/dsh-boot-handoff', '--verify', '--json'],
      unreachableEnv,
    );
    assert.equal(dshVerifyManifestOnly.exitCode, 1);
    assert.equal(dshVerifyManifestOnly.json?.ok, false);
    assert.equal(dshVerifyManifestOnly.json?.results?.[0]?.status, 'missing_deps');

    writeFileSync(join(dshDir, 'node_modules', '@deepseek-ai', 'cordis', 'index.js'), 'export {};\n', 'utf8');
    writeFileSync(join(dshDir, 'node_modules', 'react', 'index.js'), 'export {};\n', 'utf8');
    writeFileSync(join(dshDir, 'node_modules', 'react', 'jsx-runtime.js'), 'export {};\n', 'utf8');
    writeFileSync(join(dshDir, 'node_modules', '@types', 'react', 'index.d.ts'), 'export {};\n', 'utf8');
    writeFileSync(join(dshDir, 'node_modules', '@types', 'react', 'jsx-runtime.d.ts'), 'export {};\n', 'utf8');

    const dshVerifyPresent = runPrepScript(
      sandboxRepo,
      ['--only', 'examples/dsh-boot-handoff', '--verify', '--json'],
      unreachableEnv,
    );
    assert.equal(dshVerifyPresent.exitCode, 0);
    assert.equal(dshVerifyPresent.json?.ok, true);
    assert.equal(dshVerifyPresent.json?.results?.[0]?.verification?.verifiedCount, 3);

    report.checks.dshBootHandoffInterfaceContract = {
      passed: true,
      syntheticContractCheck: true,
      missingBeforeExit: dshVerifyMissing.exitCode,
      verifiedAfterExit: dshVerifyPresent.exitCode,
      verifiedCount: dshVerifyPresent.json.results[0].verification.verifiedCount,
    };

    if (jsonOutput) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log('[PASS] 1. Root package.json & pnpm-lock.yaml remain zero-React');
      console.log('[PASS] 2. Approved whitelist & flag validation enforced');
      console.log(
        `[PASS] 3. --verify before prepare fails offline (exit=${verifyBefore.exitCode}, missing=react,react-dom, absent dsh skipped)`,
      );
      console.log(
        `[PASS] 4. Empty store --offline boundary fails with ERR_PNPM_NO_OFFLINE_TARBALL (exit=${emptyOffline.exitCode})`,
      );
      if (report.checks.prepareOnlineAndOfflineReuse.skipped) {
        console.log(`[SKIP] 5. ${report.checks.prepareOnlineAndOfflineReuse.reason}`);
      } else {
        const s5 = report.checks.prepareOnlineAndOfflineReuse;
        console.log(
          `[PASS] 5. Online frozen prepare (${s5.onlineDurationMs}ms) -> offline --verify (exit=0) -> prewarmed --offline reuse (${s5.offlineDurationMs}ms) -> verified (${s5.verifiedLeafDeps.join(', ')})`,
        );
      }
      console.log(
        '[PASS] 6. Generic file:+semver leaf-dep verification contract for examples/dsh-boot-handoff (sandbox stub)',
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
