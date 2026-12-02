#!/usr/bin/env node
/**
 * Z174 Real-World Fixture Generator for Export Impact Analysis (Z17).
 *
 * Uses ONLY existing aiapp-core control/build APIs (buildPackageExport, publishExport,
 * readPublishedExport, revokePublishedExport, buildApp, initHello, prepareActivation,
 * activateRelease) in an isolated mkdtemp workspace, then copies the resulting
 * catalog.sqlite and MANIFEST.json into `tests/export-impact-z17/fixtures/generated/`.
 *
 * Usage:
 *   pnpm exec tsx tests/export-impact-z17/fixtures/generate.mjs [--out <dir>]
 */
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp, buildPackageExport } from '../../../src/build/index.js';
import {
  activateRelease,
  initHello,
  prepareActivation,
  publishExport,
  readPublishedExport,
  revokePublishedExport,
} from '../../../src/control/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT_DIR = join(__dirname, 'generated');

function parseOutDir(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out' && argv[i + 1]) {
      return resolve(argv[i + 1]);
    }
  }
  return DEFAULT_OUT_DIR;
}

function writeJson(filePath, value) {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function toPublishedExportInput(built) {
  return {
    sourceKind: 'local',
    packageId: built.packageId,
    version: built.version,
    exportName: built.exportName,
    exportKind: built.exportKind,
    interfaceVersion: built.interfaceVersion,
    artifactDigest: built.artifactDigest,
    mediaType: built.mediaType,
    byteSize: built.byteSize,
    dependencies: built.dependencies,
    bytes: built.bytes,
  };
}

function createShellPlugin(dir, id, title, heading, withClient = false) {
  mkdirSync(dir, { recursive: true });
  const exportsDecl = {
    shell: { kind: 'shell', entry: './shell.html' },
  };
  if (withClient) {
    exportsDecl.client = { kind: 'client', entry: './client.js' };
    writeFileSync(join(dir, 'client.js'), 'export function boot() {}\n', 'utf8');
  }
  writeJson(join(dir, 'plugin.json'), {
    schemaVersion: 1,
    id,
    version: '1.0.0',
    exports: exportsDecl,
  });
  writeFileSync(
    join(dir, 'shell.html'),
    `<!doctype html><html><head><title>${title}</title></head><body><h1>${heading}</h1><div id="view-root"></div></body></html>\n`,
    'utf8',
  );
}

function createViewPlugin(dir, id, version, exportsMap) {
  mkdirSync(dir, { recursive: true });
  const exportsDecl = {};
  for (const [name, spec] of Object.entries(exportsMap)) {
    const entryFile = `./${name}.js`;
    exportsDecl[name] = {
      kind: 'view',
      entry: entryFile,
      ...(spec.dependencies ? { dependencies: spec.dependencies } : {}),
    };
    writeFileSync(
      join(dir, `${name}.js`),
      `export function mount(root) {\n  if (root) root.textContent = ${JSON.stringify(spec.label)};\n  return { unmount() {} };\n}\n`,
      'utf8',
    );
  }
  writeJson(join(dir, 'plugin.json'), {
    schemaVersion: 1,
    id,
    version,
    exports: exportsDecl,
  });
}

function activateAppRelease({ dbPath, workDir, appId, environment, releaseId }) {
  const prep = prepareActivation({
    dbPath,
    workDir,
    appId,
    environment,
    targetReleaseId: releaseId,
  });
  return activateRelease({
    dbPath,
    workDir,
    appId,
    environment,
    targetReleaseId: releaseId,
    expectedReleaseGeneration: prep.expectedReleaseGeneration,
  });
}

async function main() {
  const outDir = parseOutDir(process.argv.slice(2));
  const rootDir = mkdtempSync(join(tmpdir(), 'aiapp-z174-fixture-'));
  const dbPath = join(rootDir, 'catalog.sqlite');
  const workDir = join(rootDir, 'work');
  mkdirSync(workDir, { recursive: true });

  const env = 'local';
  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    command: 'pnpm exec tsx tests/export-impact-z17/fixtures/generate.mjs',
    exports: [],
    apps: {},
  };

  try {
    // -------------------------------------------------------------------------
    // 1. Publish provider exports:
    //    - provider-pkg@1.0.0#viewX (primary target X)
    //    - provider-pkg@1.0.0#viewY (sibling export Y of same package)
    //    - provider-pkg@1.1.0#viewX (same export name X, newer version)
    //    - provider-pkg@0.9.0#viewX (published then revoked via revokePublishedExport)
    //    - wrapper-pkg@1.0.0#wrapperQ (declares dependency on provider-pkg@1.0.0#viewX)
    // -------------------------------------------------------------------------
    const providerV100Dir = join(rootDir, 'plugins', 'provider-pkg-1.0.0');
    createViewPlugin(providerV100Dir, 'provider-pkg', '1.0.0', {
      viewX: { label: 'Provider View X v1.0.0' },
      viewY: { label: 'Provider View Y v1.0.0' },
    });

    const builtX100 = await buildPackageExport({
      pluginDir: providerV100Dir,
      exportName: 'viewX',
    });
    publishExport({
      dbPath,
      workDir,
      item: toPublishedExportInput(builtX100),
      providerAppId: 'provider-app',
    });
    manifest.exports.push({
      packageId: 'provider-pkg',
      version: '1.0.0',
      exportName: 'viewX',
      exportKind: builtX100.exportKind,
      artifactDigest: builtX100.artifactDigest,
      providerAppId: 'provider-app',
      revoked: false,
    });

    const builtY100 = await buildPackageExport({
      pluginDir: providerV100Dir,
      exportName: 'viewY',
    });
    publishExport({
      dbPath,
      workDir,
      item: toPublishedExportInput(builtY100),
      providerAppId: 'provider-app',
    });
    manifest.exports.push({
      packageId: 'provider-pkg',
      version: '1.0.0',
      exportName: 'viewY',
      exportKind: builtY100.exportKind,
      artifactDigest: builtY100.artifactDigest,
      providerAppId: 'provider-app',
      revoked: false,
    });

    const providerV110Dir = join(rootDir, 'plugins', 'provider-pkg-1.1.0');
    createViewPlugin(providerV110Dir, 'provider-pkg', '1.1.0', {
      viewX: { label: 'Provider View X v1.1.0' },
    });
    const builtX110 = await buildPackageExport({
      pluginDir: providerV110Dir,
      exportName: 'viewX',
    });
    publishExport({
      dbPath,
      workDir,
      item: toPublishedExportInput(builtX110),
      providerAppId: 'provider-app',
    });
    manifest.exports.push({
      packageId: 'provider-pkg',
      version: '1.1.0',
      exportName: 'viewX',
      exportKind: builtX110.exportKind,
      artifactDigest: builtX110.artifactDigest,
      providerAppId: 'provider-app',
      revoked: false,
    });

    // Revoked version of X: provider-pkg@0.9.0#viewX
    const providerV090Dir = join(rootDir, 'plugins', 'provider-pkg-0.9.0');
    createViewPlugin(providerV090Dir, 'provider-pkg', '0.9.0', {
      viewX: { label: 'Provider View X v0.9.0 (Revoked)' },
    });
    const builtX090 = await buildPackageExport({
      pluginDir: providerV090Dir,
      exportName: 'viewX',
    });
    publishExport({
      dbPath,
      workDir,
      item: toPublishedExportInput(builtX090),
      providerAppId: 'provider-app',
    });
    revokePublishedExport({
      dbPath,
      packageId: 'provider-pkg',
      version: '0.9.0',
      exportName: 'viewX',
    });
    manifest.exports.push({
      packageId: 'provider-pkg',
      version: '0.9.0',
      exportName: 'viewX',
      exportKind: builtX090.exportKind,
      artifactDigest: builtX090.artifactDigest,
      providerAppId: 'provider-app',
      revoked: true,
    });

    const pubX100 = readPublishedExport({
      dbPath,
      workDir,
      packageId: 'provider-pkg',
      version: '1.0.0',
      exportName: 'viewX',
      expectedDigest: builtX100.artifactDigest,
    });
    const pubY100 = readPublishedExport({
      dbPath,
      workDir,
      packageId: 'provider-pkg',
      version: '1.0.0',
      exportName: 'viewY',
      expectedDigest: builtY100.artifactDigest,
    });
    const pubX110 = readPublishedExport({
      dbPath,
      workDir,
      packageId: 'provider-pkg',
      version: '1.1.0',
      exportName: 'viewX',
      expectedDigest: builtX110.artifactDigest,
    });

    // Wrapper export Q@1.0.0#wrapperQ -> depends on provider-pkg@1.0.0#viewX
    const wrapperDir = join(rootDir, 'plugins', 'wrapper-pkg-1.0.0');
    createViewPlugin(wrapperDir, 'wrapper-pkg', '1.0.0', {
      wrapperQ: {
        label: 'Wrapper Q depending on View X v1.0.0',
        dependencies: [{ packageId: 'provider-pkg', version: '1.0.0', exportName: 'viewX' }],
      },
    });
    const builtQ100 = await buildPackageExport({
      pluginDir: wrapperDir,
      exportName: 'wrapperQ',
      publishedDeps: [pubX100],
    });
    publishExport({
      dbPath,
      workDir,
      item: toPublishedExportInput(builtQ100),
      providerAppId: 'wrapper-app',
    });
    const pubQ100 = readPublishedExport({
      dbPath,
      workDir,
      packageId: 'wrapper-pkg',
      version: '1.0.0',
      exportName: 'wrapperQ',
      expectedDigest: builtQ100.artifactDigest,
    });
    manifest.exports.push({
      packageId: 'wrapper-pkg',
      version: '1.0.0',
      exportName: 'wrapperQ',
      exportKind: builtQ100.exportKind,
      artifactDigest: builtQ100.artifactDigest,
      providerAppId: 'wrapper-app',
      dependencies: [{ packageId: 'provider-pkg', version: '1.0.0', exportName: 'viewX' }],
      revoked: false,
    });

    // Helper to build, initHello, and activate an app release
    async function buildAndActivate({
      appId,
      name,
      origins,
      shellId,
      shellTitle,
      shellHeading,
      assembledExports,
      serviceRefs,
      publishedExports,
      tag,
    }) {
      const hasViews = Boolean(assembledExports?.some((a) => a.asRole === 'view'));
      const shellDir = join(rootDir, 'shells', `${shellId}-${tag ?? 'v1'}`);
      createShellPlugin(shellDir, shellId, shellTitle, shellHeading, hasViews);
      const appJsonPath = join(rootDir, `${appId}-${tag ?? 'v1'}.app.json`);
      const appSpec = {
        schemaVersion: 1,
        id: appId,
        name,
        environment: env,
        domains: origins,
        plugins: [{ id: shellId, version: '1.0.0', exports: hasViews ? ['shell', 'client'] : ['shell'] }],
      };
      if (assembledExports) {
        appSpec.assembledExports = assembledExports;
        const viewItems = assembledExports
          .filter((a) => a.asRole === 'view')
          .map((a) => ({
            id: a.viewId,
            label: a.viewLabel,
            plugin: a.packageId,
            export: a.exportName,
          }));
        if (viewItems.length > 0) {
          appSpec.views = { default: viewItems[0].id, items: viewItems };
        }
      }
      if (serviceRefs) appSpec.serviceRefs = serviceRefs;
      writeJson(appJsonPath, appSpec);

      const built = await buildApp({
        appJsonPath,
        workDir,
        pluginDirs: { [shellId]: shellDir },
        ...(publishedExports ? { publishedExports } : {}),
      });
      initHello({ dbPath, workDir, allowedOrigins: origins });
      const act = activateAppRelease({
        dbPath,
        workDir,
        appId,
        environment: env,
        releaseId: built.releaseId,
      });
      return { releaseId: built.releaseId, releaseGeneration: act.releaseGeneration };
    }

    // -------------------------------------------------------------------------
    // 2. App A (direct): single entry, current release directly assembles P@1.0.0#viewX
    // -------------------------------------------------------------------------
    const appA = await buildAndActivate({
      appId: 'app-a-direct',
      name: 'App A Direct',
      origins: ['http://127.0.0.1:4101'],
      shellId: 'app-a-shell',
      shellTitle: 'App A Home',
      shellHeading: 'App A Direct Consumer',
      assembledExports: [
        {
          packageId: 'provider-pkg',
          version: '1.0.0',
          exportName: 'viewX',
          asRole: 'view',
          viewId: 'view-x',
          viewLabel: 'View X',
          artifactDigest: builtX100.artifactDigest,
        },
      ],
      publishedExports: [pubX100],
    });
    manifest.apps['app-a-direct'] = {
      scenario: 'App A: single entry, current active release directly assembles P@1.0.0#viewX (static)',
      entries: ['http://127.0.0.1:4101'],
      activeReleaseId: appA.releaseId,
      releases: [appA.releaseId],
    };

    // -------------------------------------------------------------------------
    // 3. App B (indirect): single entry, current release assembles Q@1.0.0#wrapperQ -> P@1.0.0#viewX
    // -------------------------------------------------------------------------
    const appB = await buildAndActivate({
      appId: 'app-b-indirect',
      name: 'App B Indirect',
      origins: ['http://127.0.0.1:4102'],
      shellId: 'app-b-shell',
      shellTitle: 'App B Home',
      shellHeading: 'App B Indirect Consumer',
      assembledExports: [
        {
          packageId: 'wrapper-pkg',
          version: '1.0.0',
          exportName: 'wrapperQ',
          asRole: 'view',
          viewId: 'wrapper-q',
          viewLabel: 'Wrapper Q',
          artifactDigest: builtQ100.artifactDigest,
        },
      ],
      publishedExports: [pubQ100, pubX100],
    });
    manifest.apps['app-b-indirect'] = {
      scenario: 'App B: single entry, current active release indirectly depends on P@1.0.0#viewX via Q@1.0.0#wrapperQ',
      entries: ['http://127.0.0.1:4102'],
      activeReleaseId: appB.releaseId,
      releases: [appB.releaseId],
    };

    // -------------------------------------------------------------------------
    // 4. App C (other export): single entry, selects P@1.0.0#viewY (same package P, not X)
    // -------------------------------------------------------------------------
    const appC = await buildAndActivate({
      appId: 'app-c-other-export',
      name: 'App C Other Export',
      origins: ['http://127.0.0.1:4103'],
      shellId: 'app-c-shell',
      shellTitle: 'App C Home',
      shellHeading: 'App C Sibling Export Consumer',
      assembledExports: [
        {
          packageId: 'provider-pkg',
          version: '1.0.0',
          exportName: 'viewY',
          asRole: 'view',
          viewId: 'view-y',
          viewLabel: 'View Y',
          artifactDigest: builtY100.artifactDigest,
        },
      ],
      publishedExports: [pubY100],
    });
    manifest.apps['app-c-other-export'] = {
      scenario: 'App C: single entry, selects sibling export P@1.0.0#viewY only (no X)',
      entries: ['http://127.0.0.1:4103'],
      activeReleaseId: appC.releaseId,
      releases: [appC.releaseId],
    };

    // -------------------------------------------------------------------------
    // 5. App D (service caller only): declares serviceRefs to provider-app, no assembled export dep
    // -------------------------------------------------------------------------
    const appD = await buildAndActivate({
      appId: 'app-d-service-caller',
      name: 'App D Service Caller',
      origins: ['http://127.0.0.1:4104'],
      shellId: 'app-d-shell',
      shellTitle: 'App D Home',
      shellHeading: 'App D Service Caller Only',
      serviceRefs: [
        {
          alias: 'providerGreet',
          providerAppId: 'provider-app',
          exportName: 'greet',
          interfaceVersion: 1,
        },
      ],
    });
    manifest.apps['app-d-service-caller'] = {
      scenario: 'App D: single entry, only declares serviceRefs to provider-app (no X assembled dep)',
      entries: ['http://127.0.0.1:4104'],
      activeReleaseId: appD.releaseId,
      releases: [appD.releaseId],
    };

    // -------------------------------------------------------------------------
    // 6. App E (historical): v1 depended on P@1.0.0#viewX (activated), then v2 clean (activated)
    // -------------------------------------------------------------------------
    const appEV1 = await buildAndActivate({
      appId: 'app-e-historical',
      name: 'App E Historical',
      origins: ['http://127.0.0.1:4105'],
      shellId: 'app-e-shell',
      shellTitle: 'App E v1',
      shellHeading: 'App E v1 With View X',
      assembledExports: [
        {
          packageId: 'provider-pkg',
          version: '1.0.0',
          exportName: 'viewX',
          asRole: 'view',
          viewId: 'view-x',
          viewLabel: 'View X',
          artifactDigest: builtX100.artifactDigest,
        },
      ],
      publishedExports: [pubX100],
      tag: 'v1',
    });
    const appEV2 = await buildAndActivate({
      appId: 'app-e-historical',
      name: 'App E Historical',
      origins: ['http://127.0.0.1:4105'],
      shellId: 'app-e-shell',
      shellTitle: 'App E v2',
      shellHeading: 'App E v2 Clean Without View X',
      tag: 'v2',
    });
    manifest.apps['app-e-historical'] = {
      scenario: 'App E: historical release v1 depended on P@1.0.0#viewX; current active pointer moved to clean v2',
      entries: ['http://127.0.0.1:4105'],
      activeReleaseId: appEV2.releaseId,
      releases: [appEV1.releaseId, appEV2.releaseId],
    };

    // -------------------------------------------------------------------------
    // 7. App F (dual entry): two origins bound to the same active release depending on P@1.0.0#viewX
    // -------------------------------------------------------------------------
    const appF = await buildAndActivate({
      appId: 'app-f-dual-entry',
      name: 'App F Dual Entry',
      origins: ['http://127.0.0.1:4106', 'http://127.0.0.1:4107'],
      shellId: 'app-f-shell',
      shellTitle: 'App F Home',
      shellHeading: 'App F Dual Entry Consumer',
      assembledExports: [
        {
          packageId: 'provider-pkg',
          version: '1.0.0',
          exportName: 'viewX',
          asRole: 'view',
          viewId: 'view-x',
          viewLabel: 'View X',
          artifactDigest: builtX100.artifactDigest,
        },
      ],
      publishedExports: [pubX100],
    });
    manifest.apps['app-f-dual-entry'] = {
      scenario: 'App F: dual entry (two origins) pointing to the same active release depending on P@1.0.0#viewX',
      entries: ['http://127.0.0.1:4106', 'http://127.0.0.1:4107'],
      activeReleaseId: appF.releaseId,
      releases: [appF.releaseId],
    };

    // -------------------------------------------------------------------------
    // 8. App G (v1.1.0): single entry, current release directly assembles P@1.1.0#viewX
    // -------------------------------------------------------------------------
    const appG = await buildAndActivate({
      appId: 'app-g-v110',
      name: 'App G v1.1.0',
      origins: ['http://127.0.0.1:4108'],
      shellId: 'app-g-shell',
      shellTitle: 'App G Home',
      shellHeading: 'App G v1.1.0 Consumer',
      assembledExports: [
        {
          packageId: 'provider-pkg',
          version: '1.1.0',
          exportName: 'viewX',
          asRole: 'view',
          viewId: 'view-x',
          viewLabel: 'View X v1.1.0',
          artifactDigest: builtX110.artifactDigest,
        },
      ],
      publishedExports: [pubX110],
    });
    manifest.apps['app-g-v110'] = {
      scenario: 'App G: single entry, current active release directly assembles P@1.1.0#viewX (same name, newer version)',
      entries: ['http://127.0.0.1:4108'],
      activeReleaseId: appG.releaseId,
      releases: [appG.releaseId],
    };

    // Copy generated catalog.sqlite and write MANIFEST.json
    mkdirSync(outDir, { recursive: true });
    copyFileSync(dbPath, join(outDir, 'catalog.sqlite'));
    writeJson(join(outDir, 'MANIFEST.json'), manifest);

    console.log(`Generated fixture catalog at ${join(outDir, 'catalog.sqlite')}`);
    console.log(`Manifest written to ${join(outDir, 'MANIFEST.json')}`);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`generate failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
});
