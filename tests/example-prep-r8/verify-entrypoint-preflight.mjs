#!/usr/bin/env node
/**
 * Narrow offline regression for scripts/prepare-first-screen-examples.mjs (--verify).
 *
 * Usage:
 *   node tests/example-prep-r8/verify-entrypoint-preflight.mjs [--json]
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
import { parseSafeJson } from '../../scripts/safe-json.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..', '..');
const prepScriptSrc = join(repoRoot, 'scripts', 'prepare-first-screen-examples.mjs');
const safeJsonSrc = join(repoRoot, 'scripts', 'safe-json.mjs');
const jsonOutput = process.argv.includes('--json');

function writePkg(pkgDir, manifest, files = {}) {
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(manifest, null, 2), 'utf8');
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(pkgDir, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function runVerifyScenario(sandboxBase, name, exampleRel, examplePkg, setupFn) {
  const root = join(sandboxBase, name);
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const exDir = join(repo, ...exampleRel.split('/'));
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  mkdirSync(exDir, { recursive: true });
  mkdirSync(home, { recursive: true });

  copyFileSync(prepScriptSrc, join(repo, 'scripts', 'prepare-first-screen-examples.mjs'));
  copyFileSync(safeJsonSrc, join(repo, 'scripts', 'safe-json.mjs'));
  writeFileSync(join(exDir, 'package.json'), JSON.stringify(examplePkg, null, 2), 'utf8');
  writeFileSync(join(exDir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n", 'utf8');

  setupFn(exDir);

  const env = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    npm_config_registry: 'http://127.0.0.1:1',
  };

  const jsonRun = spawnSync(
    process.execPath,
    [join(repo, 'scripts', 'prepare-first-screen-examples.mjs'), '--only', exampleRel, '--verify', '--json'],
    { cwd: repo, env, encoding: 'utf8', timeout: 30_000 },
  );
  const textRun = spawnSync(
    process.execPath,
    [join(repo, 'scripts', 'prepare-first-screen-examples.mjs'), '--only', exampleRel, '--verify'],
    { cwd: repo, env, encoding: 'utf8', timeout: 30_000 },
  );

  const parsed = JSON.parse(jsonRun.stdout);
  return {
    scenario: name,
    example: exampleRel,
    exitCode: jsonRun.status,
    textExitCode: textRun.status,
    ok: parsed.ok,
    status: parsed.results?.[0]?.status,
    verification: parsed.results?.[0]?.verification,
    remediation: parsed.results?.[0]?.remediation ?? null,
    stderrExcerpt: textRun.stderr.trim(),
    stdoutExcerpt: textRun.stdout.trim(),
    nodeModulesExistsAfter: existsSync(join(exDir, 'node_modules')),
  };
}

function checkRootZeroReact() {
  const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const allRootDeps = {
    ...(rootPkg.dependencies ?? {}),
    ...(rootPkg.devDependencies ?? {}),
    ...(rootPkg.optionalDependencies ?? {}),
    ...(rootPkg.peerDependencies ?? {}),
  };
  const reactDeps = Object.keys(allRootDeps).filter(
    (n) => n === 'react' || n === 'react-dom' || n.startsWith('@types/react'),
  );
  const rootLock = readFileSync(join(repoRoot, 'pnpm-lock.yaml'), 'utf8');
  const hasReactInLock = /^\s+['"]?(react|react-dom)(?:@|:)/m.test(rootLock);
  assert.deepEqual(reactDeps, [], `root package.json must stay zero-React: ${reactDeps.join(', ')}`);
  assert.equal(hasReactInLock, false, 'root pnpm-lock.yaml must stay zero-React');
  return { ok: true, reactDeps, hasReactInLock };
}

function main() {
  const sandboxBase = mkdtempSync(join(tmpdir(), 'aiapp-zm02-z4-entrypoint-'));
  const reactExamplePkg = {
    name: 'aiapp-example-react-first-screen',
    private: true,
    dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
  };
  const reactManifest = {
    name: 'react',
    version: '19.3.1',
    main: 'index.js',
    exports: {
      '.': { default: './index.js' },
      './jsx-runtime': { default: './jsx-runtime.js' },
      './package.json': './package.json',
    },
  };
  const reactDomManifest = {
    name: 'react-dom',
    version: '19.3.1',
    main: 'index.js',
    exports: {
      '.': { default: './index.js' },
      './client': { default: './client.js' },
      './package.json': './package.json',
    },
  };

  try {
    const rootZeroReact = checkRootZeroReact();

    const complete = runVerifyScenario(sandboxBase, 'complete_fixture', 'examples/react-first-screen', reactExamplePkg, (ex) => {
      writePkg(join(ex, 'node_modules', 'react'), reactManifest, {
        'index.js': 'module.exports = {};\n',
        'jsx-runtime.js': 'module.exports = {};\n',
      });
      writePkg(join(ex, 'node_modules', 'react-dom'), reactDomManifest, {
        'index.js': 'module.exports = {};\n',
        'client.js': 'module.exports = {};\n',
      });
    });
    assert.equal(complete.exitCode, 0);
    assert.equal(complete.textExitCode, 0);
    assert.equal(complete.ok, true);
    assert.equal(complete.status, 'verified');
    assert.equal(complete.verification.verifiedCount, 2);

    const missingJsx = runVerifyScenario(sandboxBase, 'missing_react_jsx_runtime', 'examples/react-first-screen', reactExamplePkg, (ex) => {
      writePkg(join(ex, 'node_modules', 'react'), reactManifest, {
        'index.js': 'module.exports = {};\n',
      });
      writePkg(join(ex, 'node_modules', 'react-dom'), reactDomManifest, {
        'index.js': 'module.exports = {};\n',
        'client.js': 'module.exports = {};\n',
      });
    });
    assert.equal(missingJsx.exitCode, 1);
    assert.equal(missingJsx.textExitCode, 1);
    assert.equal(missingJsx.ok, false);
    assert.equal(missingJsx.status, 'missing_deps');
    assert.equal(missingJsx.verification.missing.length, 1);
    assert.equal(missingJsx.verification.missing[0].name, 'react');
    assert.match(missingJsx.verification.missing[0].reason, /react\/jsx-runtime/);
    assert.match(missingJsx.verification.missing[0].reason, /missing file/);
    assert.match(missingJsx.stderrExcerpt, /react\/jsx-runtime/);
    assert.match(missingJsx.stderrExcerpt, /Reinstall cleanly:/);
    assert.ok(missingJsx.remediation?.cleanReinstallOffline);

    const missingClient = runVerifyScenario(sandboxBase, 'missing_react_dom_client', 'examples/react-first-screen', reactExamplePkg, (ex) => {
      writePkg(join(ex, 'node_modules', 'react'), reactManifest, {
        'index.js': 'module.exports = {};\n',
        'jsx-runtime.js': 'module.exports = {};\n',
      });
      writePkg(join(ex, 'node_modules', 'react-dom'), reactDomManifest, {
        'index.js': 'module.exports = {};\n',
      });
    });
    assert.equal(missingClient.exitCode, 1);
    assert.equal(missingClient.textExitCode, 1);
    assert.equal(missingClient.ok, false);
    assert.equal(missingClient.status, 'missing_deps');
    assert.equal(missingClient.verification.missing.length, 1);
    assert.equal(missingClient.verification.missing[0].name, 'react-dom');
    assert.match(missingClient.verification.missing[0].reason, /react-dom\/client/);
    assert.match(missingClient.stderrExcerpt, /react-dom\/client/);

    const unexportedJsx = runVerifyScenario(sandboxBase, 'unexported_jsx_runtime_subpath', 'examples/react-first-screen', reactExamplePkg, (ex) => {
      writePkg(
        join(ex, 'node_modules', 'react'),
        { name: 'react', version: '19.3.1', main: 'index.js', exports: { '.': { default: './index.js' } } },
        { 'index.js': 'module.exports = {};\n', 'jsx-runtime.js': 'module.exports = {};\n' },
      );
      writePkg(join(ex, 'node_modules', 'react-dom'), reactDomManifest, {
        'index.js': 'module.exports = {};\n',
        'client.js': 'module.exports = {};\n',
      });
    });
    assert.equal(unexportedJsx.exitCode, 1);
    assert.equal(unexportedJsx.ok, false);
    assert.match(unexportedJsx.verification.missing[0].reason, /not exported/);

    const notInstalled = runVerifyScenario(sandboxBase, 'not_installed_no_node_modules', 'examples/react-first-screen', reactExamplePkg, () => {});
    assert.equal(notInstalled.exitCode, 1);
    assert.equal(notInstalled.ok, false);
    assert.equal(notInstalled.nodeModulesExistsAfter, false);
    assert.deepEqual(
      notInstalled.verification.missing.map((m) => m.name).sort(),
      ['react', 'react-dom'],
    );

    const composerPkg = {
      name: 'aiapp-example-dsh-official-composer',
      private: true,
      dependencies: {
        '@deepseek-ai/dsh-client-ui-renderer': 'file:./upstream/ui-renderer',
        react: '19.3.1',
      },
    };
    const missingRendererClient = runVerifyScenario(sandboxBase, 'missing_renderer_client', 'examples/dsh-official-composer', composerPkg, (ex) => {
      mkdirSync(join(ex, 'upstream', 'ui-renderer'), { recursive: true });
      writePkg(join(ex, 'node_modules', '@deepseek-ai', 'dsh-client-ui-renderer'), {
        name: '@deepseek-ai/dsh-client-ui-renderer',
        version: '0.2.2-rc.4',
        exports: { './client': './src/client/index.ts' },
      });
      writePkg(join(ex, 'node_modules', 'react'), reactManifest, {
        'index.js': 'module.exports = {};\n',
        'jsx-runtime.js': 'module.exports = {};\n',
      });
    });
    assert.equal(missingRendererClient.exitCode, 1);
    assert.equal(missingRendererClient.ok, false);
    assert.match(missingRendererClient.verification.missing[0].reason, /@deepseek-ai\/dsh-client-ui-renderer\/client/);

    const completeRendererClient = runVerifyScenario(sandboxBase, 'complete_renderer_client', 'examples/dsh-official-composer', composerPkg, (ex) => {
      mkdirSync(join(ex, 'upstream', 'ui-renderer'), { recursive: true });
      writePkg(
        join(ex, 'node_modules', '@deepseek-ai', 'dsh-client-ui-renderer'),
        {
          name: '@deepseek-ai/dsh-client-ui-renderer',
          version: '0.2.2-rc.4',
          exports: { './client': './src/client/index.ts' },
        },
        { 'src/client/index.ts': 'export {};\n' },
      );
      writePkg(join(ex, 'node_modules', 'react'), reactManifest, {
        'index.js': 'module.exports = {};\n',
        'jsx-runtime.js': 'module.exports = {};\n',
      });
    });
    assert.equal(completeRendererClient.exitCode, 0);
    assert.equal(completeRendererClient.ok, true);

    const guardRoot = join(sandboxBase, 'guards');
    const guardRepo = join(guardRoot, 'repo');
    const guardHome = join(guardRoot, 'home');
    mkdirSync(join(guardRepo, 'scripts'), { recursive: true });
    mkdirSync(guardHome, { recursive: true });
    copyFileSync(prepScriptSrc, join(guardRepo, 'scripts', 'prepare-first-screen-examples.mjs'));
    copyFileSync(safeJsonSrc, join(guardRepo, 'scripts', 'safe-json.mjs'));
    const guardEnv = { PATH: process.env.PATH ?? '', HOME: guardHome, npm_config_registry: 'http://127.0.0.1:1' };

    const rejectArbitrary = spawnSync(
      process.execPath,
      [join(guardRepo, 'scripts', 'prepare-first-screen-examples.mjs'), '--only', 'examples/hello', '--verify', '--json'],
      { cwd: guardRepo, env: guardEnv, encoding: 'utf8' },
    );
    assert.equal(rejectArbitrary.status, 1);
    assert.match(JSON.parse(rejectArbitrary.stdout).error ?? '', /whitelist/i);

    const rejectConflict = spawnSync(
      process.execPath,
      [join(guardRepo, 'scripts', 'prepare-first-screen-examples.mjs'), '--verify', '--offline', '--json'],
      { cwd: guardRepo, env: guardEnv, encoding: 'utf8' },
    );
    assert.equal(rejectConflict.status, 1);
    const rejectConflictJson = parseSafeJson(rejectConflict.stdout);
    assert.equal(rejectConflictJson.ok, false);
    assert.match(
      typeof rejectConflictJson.error === 'string' ? rejectConflictJson.error : '',
      /--verify cannot be combined with --offline/,
    );

    const versionMismatch = runVerifyScenario(sandboxBase, 'version_mismatch', 'examples/react-first-screen', reactExamplePkg, (ex) => {
      writePkg(
        join(ex, 'node_modules', 'react'),
        { ...reactManifest, version: '19.2.0' },
        { 'index.js': 'module.exports = {};\n', 'jsx-runtime.js': 'module.exports = {};\n' },
      );
      writePkg(join(ex, 'node_modules', 'react-dom'), reactDomManifest, {
        'index.js': 'module.exports = {};\n',
        'client.js': 'module.exports = {};\n',
      });
    });
    assert.equal(versionMismatch.exitCode, 1);
    assert.equal(versionMismatch.ok, false);
    assert.match(versionMismatch.verification.missing[0].reason, /version mismatch/i);

    const summary = {
      ok: true,
      rootZeroReact,
      preservedGuards: {
        whitelistRejectExit: rejectArbitrary.status,
        conflictingFlagsRejectExit: rejectConflict.status,
        versionMismatchExit: versionMismatch.exitCode,
      },
      scenarios: [
        complete,
        missingJsx,
        missingClient,
        unexportedJsx,
        notInstalled,
        missingRendererClient,
        completeRendererClient,
        versionMismatch,
      ].map((s) => ({
        scenario: s.scenario,
        example: s.example,
        exitCode: s.exitCode,
        ok: s.ok,
        status: s.status,
        missingReasons: (s.verification?.missing ?? []).map((m) => `${m.name}: ${m.reason}`),
        remediationCleanReinstall: s.remediation?.cleanReinstallOffline ?? null,
      })),
    };

    if (jsonOutput) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      for (const s of summary.scenarios) {
        console.log(`[PASS] ${s.scenario} (exit=${s.exitCode}, ok=${s.ok}, status=${s.status})`);
      }
    }
  } finally {
    rmSync(sandboxBase, { recursive: true, force: true });
  }
}

main();
