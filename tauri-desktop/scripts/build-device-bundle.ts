import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const FORBIDDEN_SYMBOLS = [
  'hello-provider',
  'dsh-host',
  'select_test_file',
  'report_verification_result',
  'AIAPP_TAURI_TEST_FILE',
  'AIAPP_TAURI_SELECT_CANCEL',
  'AIAPP_TAURI_REPORT_PATH',
  'AIAPP_TAURI_AUTO_EXIT',
] as const;

interface CliOptions {
  kernelPath: string;
  kernelVersion: string;
}

function parseArgs(argv: string[]): CliOptions {
  let kernelPath = 'vendor/dsh-kernel/0.2.2-rc.4/base.mjs';
  let kernelVersion = '0.2.2-rc.4';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--kernel-path' && i + 1 < argv.length) {
      kernelPath = argv[i + 1]!;
      i += 1;
    } else if (arg?.startsWith('--kernel-path=')) {
      kernelPath = arg.slice('--kernel-path='.length);
    } else if (arg === '--kernel-version' && i + 1 < argv.length) {
      kernelVersion = argv[i + 1]!;
      i += 1;
    } else if (arg?.startsWith('--kernel-version=')) {
      kernelVersion = arg.slice('--kernel-version='.length);
    }
  }

  return { kernelPath, kernelVersion };
}

function sha256Prefixed(buf: Buffer | string): string {
  const hash = createHash('sha256').update(buf).digest('hex');
  return `sha256:${hash}`;
}

async function main(): Promise<void> {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, '../..');
  const tauriRoot = resolve(repoRoot, 'tauri-desktop');
  const distDir = resolve(tauriRoot, 'dist');
  const frontendSrcDir = resolve(tauriRoot, 'frontend-src');
  const pluginDir = resolve(repoRoot, 'examples/dsh-plugins/device-file-reader-v1_1');
  const pluginHostSrc = resolve(pluginDir, 'host.ts');
  const pluginManifestPath = resolve(pluginDir, 'plugin.json');
  const appManifestPath = resolve(pluginDir, 'app.json');

  const opts = parseArgs(process.argv.slice(2));
  const resolvedKernelPath = resolve(repoRoot, opts.kernelPath);

  const [pluginJsonRaw, appJsonRaw, kernelBuf, pluginSrcBuf] = await Promise.all([
    readFile(pluginManifestPath, 'utf8'),
    readFile(appManifestPath, 'utf8'),
    readFile(resolvedKernelPath),
    readFile(pluginHostSrc),
  ]);

  const pluginJson = JSON.parse(pluginJsonRaw) as { id: string; version: string };
  const appJson = JSON.parse(appJsonRaw) as {
    dshKernel?: { version?: string; runtimeArtifactSha256?: string };
  };

  if (appJson.dshKernel?.version && appJson.dshKernel.version !== opts.kernelVersion) {
    throw new Error(
      `Kernel version mismatch: app.json locks ${appJson.dshKernel.version}, got ${opts.kernelVersion}`,
    );
  }

  const kernelSha256 = sha256Prefixed(kernelBuf);
  if (
    appJson.dshKernel?.runtimeArtifactSha256 &&
    appJson.dshKernel.runtimeArtifactSha256 !== kernelSha256
  ) {
    throw new Error(
      `Kernel SHA-256 mismatch: expected ${appJson.dshKernel.runtimeArtifactSha256}, got ${kernelSha256}`,
    );
  }

  await rm(distDir, { recursive: true, force: true });
  await mkdir(distDir, { recursive: true });

  await Promise.all([
    copyFile(resolvedKernelPath, join(distDir, 'dsh-kernel-base.js')),
    copyFile(join(frontendSrcDir, 'index.html'), join(distDir, 'index.html')),
    writeFile(
      join(distDir, 'cordis.js'),
      "export { Context, Service, symbols } from './dsh-kernel-base.js';\n",
      'utf8',
    ),
  ]);

  // Bundle plugin directly from examples/dsh-plugins/device-file-reader-v1_1/host.ts
  await esbuild.build({
    entryPoints: [pluginHostSrc],
    outfile: join(distDir, 'device-file-reader-host.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    external: ['node:*'],
  });

  // Bundle frontend UI and node:* shims
  await esbuild.build({
    entryPoints: [join(frontendSrcDir, 'app.ts')],
    outfile: join(distDir, 'app.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    external: ['./dsh-kernel-base.js', './device-file-reader-host.js'],
  });

  await esbuild.build({
    entryPoints: [join(frontendSrcDir, 'tauri-node-fs-promises.ts')],
    outfile: join(distDir, 'tauri-node-fs-promises.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
  });

  await esbuild.build({
    entryPoints: [join(frontendSrcDir, 'tauri-node-stub.ts')],
    outfile: join(distDir, 'tauri-node-stub.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
  });

  const distFiles = (await readdir(distDir)).sort();
  const filesManifest: Record<string, { sha256: string; bytes: number }> = {};
  const forbiddenHits: Array<{ file: string; symbol: string }> = [];

  for (const name of distFiles) {
    const filePath = join(distDir, name);
    const content = await readFile(filePath);
    filesManifest[name] = {
      sha256: sha256Prefixed(content),
      bytes: content.byteLength,
    };

    if (name !== 'dsh-kernel-base.js') {
      const text = content.toString('utf8');
      for (const sym of FORBIDDEN_SYMBOLS) {
        if (text.includes(sym)) {
          forbiddenHits.push({ file: name, symbol: sym });
        }
      }
    }
  }

  if (forbiddenHits.length > 0) {
    throw new Error(
      `Forbidden symbols found in dist bundle: ${JSON.stringify(forbiddenHits)}`,
    );
  }

  const pluginSourceSha256 = sha256Prefixed(pluginSrcBuf);
  const bundledHostSha256 = filesManifest['device-file-reader-host.js']?.sha256;
  if (!bundledHostSha256) {
    throw new Error('Missing device-file-reader-host.js in dist/');
  }

  const manifest = {
    schemaVersion: 1,
    buildMode: 'normal',
    pluginId: pluginJson.id,
    pluginVersion: pluginJson.version,
    pluginSourcePath: relative(repoRoot, pluginHostSrc),
    pluginSourceSha256,
    bundledHostPath: 'tauri-desktop/dist/device-file-reader-host.js',
    bundledHostSha256,
    kernelVersion: opts.kernelVersion,
    kernelPath: relative(repoRoot, resolvedKernelPath),
    kernelSha256,
    purityCheck: {
      clean: true,
      forbiddenSymbolsChecked: [...FORBIDDEN_SYMBOLS],
      forbiddenSymbolsFound: [],
    },
    files: filesManifest,
  };

  await writeFile(
    join(distDir, 'bundle-manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );

  console.log(
    JSON.stringify(
      {
        ok: true,
        distDir: relative(repoRoot, distDir),
        plugin: `${pluginJson.id}@${pluginJson.version}`,
        kernelVersion: opts.kernelVersion,
        kernelSha256,
        pluginSourceSha256,
        bundledHostSha256,
      },
      null,
      2,
    ),
  );
}

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
