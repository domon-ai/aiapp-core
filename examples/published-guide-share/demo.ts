// Dual-App published-guide sharing demo (`examples/published-guide-share`).
//
// Demonstrates:
// 1. Publishing a `public-detail` export (`guide`) into an isolated SQLite catalog.
// 2. Building Provider App (`guide` mounted at `/docs/guide`) and Consumer App
//    (`guide` assembled via `assembledExports` with `asRole: 'public-page'` +
//    `artifactDigest`, mounted at `/learn/start`) after deleting the staged
//    provider plugin source directory.
// 3. Verifying that Consumer's build delivers ONLY the selected static artifacts
//    (`shell` + `public-page:/learn/start`), never Provider's shell or `/docs/guide`.
// 4. Serving both apps on ephemeral loopback ports (`port: 0`), verifying both
//    `/docs/guide` (Provider) and `/learn/start` (Consumer) serve exact Body A
//    cleanly with distinct canonical `Link` headers and zero `<script>` tags, and
//    returning 404 on unselected routes.
// 5. Cleaning up servers and auto-created temp dirs on exit (while refusing to
//    overwrite an existing non-empty directory if `--out <dir>` is passed).
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp, buildPackageExport, publicPageArtifactRole } from '../../src/build/index.js';
import type { PublishedExportInput } from '../../src/contracts/index.js';
import {
  initHello,
  publishExport,
  readPublishedExport,
  runMigrations,
} from '../../src/control/index.js';
import { startDevServer, type DevServer } from '../../src/runtime/entry.js';

const TEMP_DIR_PREFIX = 'aiapp-published-guide-share-';
const SCRIPT_TAG_RE = /<script\b/i;

interface CliOptions {
  outDir?: string;
  json: boolean;
  keep: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = { json: false, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--out') {
      const value = argv[++i];
      if (!value) throw new Error('--out expects a directory path');
      opts.outDir = resolve(value);
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--keep') {
      opts.keep = true;
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return opts;
}

function prepareRootDir(opts: CliOptions): { rootDir: string; ownedTempDir: boolean } {
  if (!opts.outDir) {
    return {
      rootDir: mkdtempSync(join(tmpdir(), TEMP_DIR_PREFIX)),
      ownedTempDir: true,
    };
  }
  if (existsSync(opts.outDir)) {
    if (!statSync(opts.outDir).isDirectory()) {
      throw new Error(`--out path exists and is not a directory: ${opts.outDir}`);
    }
    if (readdirSync(opts.outDir).length > 0) {
      throw new Error(`refusing to overwrite non-empty --out directory: ${opts.outDir}`);
    }
  } else {
    mkdirSync(opts.outDir, { recursive: true });
  }
  return { rootDir: opts.outDir, ownedTempDir: false };
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function assertCleanStaticBodyA(label: string, body: string): void {
  if (SCRIPT_TAG_RE.test(body)) {
    throw new Error(`${label}: unexpected <script> tag in static public page`);
  }
  if (!body.includes('Published Guide Body A') || !body.includes('data-guide="body-a"')) {
    throw new Error(`${label}: expected distinct Body A content, got:\n${body}`);
  }
}

async function fetchText(url: string): Promise<{ status: number; body: string; link: string | null }> {
  const res = await fetch(url);
  const body = await res.text();
  return { status: res.status, body, link: res.headers.get('link') };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const exampleDir = dirname(fileURLToPath(import.meta.url));
  const { rootDir, ownedTempDir } = prepareRootDir(opts);

  let providerServer: DevServer | undefined;
  let consumerServer: DevServer | undefined;

  try {
    const dbPath = join(rootDir, 'catalog.sqlite');
    const exportWorkDir = join(rootDir, 'export-catalog');
    const providerWorkDir = join(rootDir, 'provider-work');
    const consumerWorkDir = join(rootDir, 'consumer-work');
    const stagedProviderPluginDir = join(rootDir, 'staged-provider-plugin');
    const stagedConsumerPluginDir = join(rootDir, 'staged-consumer-plugin');

    mkdirSync(exportWorkDir, { recursive: true });
    mkdirSync(providerWorkDir, { recursive: true });
    mkdirSync(consumerWorkDir, { recursive: true });

    // Stage plugins into the isolated temp dir so the example source tree is never mutated,
    // and so we can physically delete the staged provider source before building Consumer.
    cpSync(join(exampleDir, 'provider-plugin'), stagedProviderPluginDir, { recursive: true });
    cpSync(join(exampleDir, 'consumer-plugin'), stagedConsumerPluginDir, { recursive: true });

    runMigrations(dbPath);

    // Start both dev servers on OS-assigned ephemeral loopback ports (port: 0).
    providerServer = await startDevServer({ dbPath, workDir: providerWorkDir, port: 0 });
    consumerServer = await startDevServer({ dbPath, workDir: consumerWorkDir, port: 0 });

    // 1. Build Provider App (`guide` mounted at `/docs/guide`).
    const providerAppJson = JSON.parse(
      readFileSync(join(exampleDir, 'provider-app.json'), 'utf8'),
    ) as Record<string, unknown>;
    providerAppJson['domains'] = [providerServer.origin];
    const stagedProviderAppPath = join(rootDir, 'provider-app.json');
    writeFileSync(stagedProviderAppPath, `${JSON.stringify(providerAppJson, null, 2)}\n`, 'utf8');

    const providerBuild = await buildApp({
      appJsonPath: stagedProviderAppPath,
      workDir: providerWorkDir,
      pluginDirs: { 'published-guide-provider': stagedProviderPluginDir },
    });

    // 2. Publish Provider's `public-detail` export (`guide`) to the catalog.
    const builtGuide = await buildPackageExport({
      pluginDir: stagedProviderPluginDir,
      exportName: 'guide',
    });
    const pubResult = publishExport({
      dbPath,
      workDir: exportWorkDir,
      item: builtGuide,
      providerAppId: 'guide-provider-app',
    });

    // Physically delete the staged provider plugin source before building Consumer App.
    rmSync(stagedProviderPluginDir, { recursive: true, force: true });
    if (existsSync(stagedProviderPluginDir)) {
      throw new Error('staged provider plugin directory should have been deleted');
    }

    // 3. Build Consumer App from template, selecting the published `guide` by digest at `/learn/start`.
    const consumerAppTemplate = readFileSync(
      join(exampleDir, 'consumer-app.template.json'),
      'utf8',
    ).replace('__PUBLISHED_GUIDE_DIGEST__', pubResult.artifactDigest);
    const consumerAppJson = JSON.parse(consumerAppTemplate) as Record<string, unknown>;
    consumerAppJson['domains'] = [consumerServer.origin];
    const stagedConsumerAppPath = join(rootDir, 'consumer-app.json');
    writeFileSync(stagedConsumerAppPath, `${JSON.stringify(consumerAppJson, null, 2)}\n`, 'utf8');

    const publishedGuideItem: PublishedExportInput = readPublishedExport({
      dbPath,
      workDir: exportWorkDir,
      artifactDir: join(exportWorkDir, 'artifacts'),
      packageId: 'published-guide-provider',
      version: '1.0.0',
      exportName: 'guide',
      expectedDigest: pubResult.artifactDigest,
    });

    const consumerBuild = await buildApp({
      appJsonPath: stagedConsumerAppPath,
      workDir: consumerWorkDir,
      pluginDirs: { 'published-guide-consumer': stagedConsumerPluginDir },
      publishedExports: [publishedGuideItem],
    });

    // Verify Consumer delivers ONLY the selected static artifacts (`shell-source`, `index-html`, `public-page:/learn/start`).
    const expectedConsumerRoles = new Set([
      'shell-source',
      'index-html',
      publicPageArtifactRole('/learn/start'),
    ]);
    const actualConsumerRoles = new Set(consumerBuild.lock.artifacts.map((a) => a.role));
    if (
      actualConsumerRoles.size !== expectedConsumerRoles.size ||
      ![...expectedConsumerRoles].every((r) => actualConsumerRoles.has(r))
    ) {
      throw new Error(
        `unexpected consumer artifacts: expected ${[...expectedConsumerRoles].join(', ')}, got ${[...actualConsumerRoles].join(', ')}`,
      );
    }
    const consumerArtifactDigests = new Set(
      consumerBuild.lock.artifacts.map((a) => a.digest.replace(/^sha256:/, '')),
    );
    const consumerArtifactFiles = readdirSync(join(consumerWorkDir, 'artifacts'));
    if (
      consumerArtifactFiles.length !== consumerArtifactDigests.size ||
      !consumerArtifactFiles.every((f) => consumerArtifactDigests.has(f))
    ) {
      throw new Error(
        `consumer workDir/artifacts contains unexpected files: ${consumerArtifactFiles.join(', ')}`,
      );
    }

    // 4. Register & activate both apps in the catalog.
    const providerInit = initHello({
      dbPath,
      workDir: providerWorkDir,
      allowedOrigins: [providerServer.origin],
    });
    const consumerInit = initHello({
      dbPath,
      workDir: consumerWorkDir,
      allowedOrigins: [consumerServer.origin],
    });

    // 5. Verify HTTP serving on both ephemeral loopback servers.
    const providerHome = await fetchText(`${providerServer.origin}/`);
    const providerGuide = await fetchText(`${providerServer.origin}/docs/guide`);
    const providerUnselected = await fetchText(`${providerServer.origin}/learn/start`);

    const consumerHome = await fetchText(`${consumerServer.origin}/`);
    const consumerGuide = await fetchText(`${consumerServer.origin}/learn/start`);
    const consumerUnselected = await fetchText(`${consumerServer.origin}/docs/guide`);

    if (providerHome.status !== 200 || !providerHome.body.includes('Provider App Home')) {
      throw new Error(`provider / failed: status=${providerHome.status}`);
    }
    if (providerGuide.status !== 200) {
      throw new Error(`provider /docs/guide failed: status=${providerGuide.status}`);
    }
    assertCleanStaticBodyA('provider /docs/guide', providerGuide.body);
    if (providerGuide.link !== `<${providerServer.origin}/docs/guide>; rel="canonical"`) {
      throw new Error(`provider /docs/guide unexpected Link header: ${providerGuide.link}`);
    }
    if (providerUnselected.status !== 404) {
      throw new Error(`provider /learn/start expected 404, got ${providerUnselected.status}`);
    }

    if (consumerHome.status !== 200 || !consumerHome.body.includes('Consumer App Home')) {
      throw new Error(`consumer / failed: status=${consumerHome.status}`);
    }
    if (consumerGuide.status !== 200) {
      throw new Error(`consumer /learn/start failed: status=${consumerGuide.status}`);
    }
    assertCleanStaticBodyA('consumer /learn/start', consumerGuide.body);
    if (consumerGuide.link !== `<${consumerServer.origin}/learn/start>; rel="canonical"`) {
      throw new Error(`consumer /learn/start unexpected Link header: ${consumerGuide.link}`);
    }
    if (consumerUnselected.status !== 404) {
      throw new Error(`consumer /docs/guide expected 404, got ${consumerUnselected.status}`);
    }

    if (providerGuide.body !== consumerGuide.body) {
      throw new Error('provider /docs/guide and consumer /learn/start did not serve identical Body A');
    }

    const summary = {
      ok: true,
      publishedGuideDigest: pubResult.artifactDigest,
      provider: {
        origin: providerServer.origin,
        releaseId: providerInit.releaseId,
        buildReleaseId: providerBuild.releaseId,
        guidePath: '/docs/guide',
        guideStatus: providerGuide.status,
        guideSha256: sha256Hex(providerGuide.body),
        canonicalLink: providerGuide.link,
      },
      consumer: {
        origin: consumerServer.origin,
        releaseId: consumerInit.releaseId,
        buildReleaseId: consumerBuild.releaseId,
        guidePath: '/learn/start',
        guideStatus: consumerGuide.status,
        guideSha256: sha256Hex(consumerGuide.body),
        canonicalLink: consumerGuide.link,
        artifactRoles: [...actualConsumerRoles],
      },
    };

    if (opts.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(`published-guide-share demo ok`);
      console.log(`  digest:   ${pubResult.artifactDigest}`);
      console.log(`  provider: ${providerServer.origin}/docs/guide -> 200 (${providerGuide.link})`);
      console.log(`  consumer: ${consumerServer.origin}/learn/start -> 200 (${consumerGuide.link})`);
      console.log(`  consumer artifacts: ${[...actualConsumerRoles].join(', ')}`);
    }
  } finally {
    await Promise.all([
      providerServer?.close().catch(() => {}),
      consumerServer?.close().catch(() => {}),
    ]);
    if (ownedTempDir && !opts.keep) {
      rmSync(rootDir, { recursive: true, force: true });
    }
  }
}

main().catch((err: unknown) => {
  console.error(`published-guide-share demo failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
