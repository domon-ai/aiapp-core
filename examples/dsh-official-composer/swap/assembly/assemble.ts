// Cross-app closed-source assembly for the DSH official composer view-swap demo.
//
// Provider phase:
//   1. Copies `swap/provider` to `<ownedRunDir>/provider-src-copy`.
//   2. Builds `draft-inspector-provider` into `<ownedRunDir>/provider-work` and
//      registers its release in `<ownedRunDir>/catalog.sqlite`.
//   3. Builds `draft-inspector-view@1.0.0#previewView` and publishes it to
//      `<ownedRunDir>/catalog.sqlite` + `<ownedRunDir>/published-artifacts`.
//   4. Deletes `<ownedRunDir>/provider-src-copy` completely BEFORE the consumer
//      build begins.
//
// Consumer phase:
//   1. Reads `draft-inspector-view@1.0.0#previewView` from `catalog.sqlite` +
//      `published-artifacts` via `readPublishedExport`.
//   2. Writes `<ownedRunDir>/consumer-app.resolved.json` combining the thin
//      swap shell, official DSH Lexical editor, local workerd host, and the
//      published foreign view export.
//   3. Builds the consumer app via `buildApp` with `publishedExports`.
//   4. Prepares the pinned `dsh-v0.2.2-rc.4` kernel and registers/activates the
//      consumer release in `<ownedRunDir>/catalog.sqlite`.
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp, buildPackageExport } from '../../../../src/build/index.js';
import type { CompositionLockViews, Digest, DshKernelPin, KernelIdentity } from '../../../../src/contracts/index.js';
import {
  initHello,
  prepareDshKernel,
  publishExport,
  readPublishedExport,
  SUPPORTED_DSH_KERNELS,
} from '../../../../src/control/index.js';

export interface AssembleComposerSwapOptions {
  origin?: string;
  workRoot?: string;
  keepTempDir?: boolean;
}

export interface AssembleComposerSwapResult {
  ownedRunDir: string;
  dbPath: string;
  providerAppId: string;
  providerReleaseId: Digest;
  providerPackageId: string;
  providerExportName: string;
  providerExportDigest: Digest;
  providerSourceCopyRemovedBeforeConsumerBuild: boolean;
  consumerAppId: string;
  consumerReleaseId: Digest;
  consumerWorkDir: string;
  kernelIdentity: KernelIdentity | DshKernelPin | null;
  views: CompositionLockViews | null;
  cleanup: () => void;
}

const THIS_FILE = fileURLToPath(import.meta.url);
const ASSEMBLY_DIR = dirname(THIS_FILE);
const SWAP_ROOT = resolve(ASSEMBLY_DIR, '..');
const COMPOSER_ROOT = resolve(SWAP_ROOT, '..');

const DEFAULT_CONSUMER_ORIGIN = 'http://127.0.0.1:8790';
const PINNED_KERNEL_TAG = 'dsh-v0.2.2-rc.4';

function createOwnedRunDir(workRoot?: string): string {
  if (workRoot !== undefined) {
    const parent = resolve(workRoot);
    mkdirSync(parent, { recursive: true });
    return mkdtempSync(join(parent, 'run-'));
  }
  return mkdtempSync(join(tmpdir(), 'aiapp-composer-swap-'));
}

function getPinnedDshKernel(): DshKernelPin {
  const entry = SUPPORTED_DSH_KERNELS.find((k) => k.upstreamTag === PINNED_KERNEL_TAG);
  if (entry === undefined) {
    throw new Error(
      `assembleComposerSwap: pinned kernel "${PINNED_KERNEL_TAG}" not found in SUPPORTED_DSH_KERNELS`,
    );
  }
  return {
    upstreamTag: entry.upstreamTag,
    version: entry.version,
    commit: entry.commit,
    pluginInterfaceVersion: entry.pluginInterfaceVersion,
    runtimeArtifactSha256: entry.runtimeArtifactSha256,
    sdkSha256: entry.sdkSha256,
  };
}

export async function assembleComposerSwap(
  opts?: AssembleComposerSwapOptions,
): Promise<AssembleComposerSwapResult> {
  const ownedRunDir = createOwnedRunDir(opts?.workRoot);
  const cleanup = (): void => {
    if (opts?.keepTempDir) return;
    rmSync(ownedRunDir, { recursive: true, force: true });
  };

  const dbPath = join(ownedRunDir, 'catalog.sqlite');
  const publishedArtifactDir = join(ownedRunDir, 'published-artifacts');
  const providerSrcCopy = join(ownedRunDir, 'provider-src-copy');
  const providerWorkDir = join(ownedRunDir, 'provider-work');
  const consumerWorkDir = join(ownedRunDir, 'consumer-work');

  const providerSourceDir = join(SWAP_ROOT, 'provider');
  const consumerShellDir = join(SWAP_ROOT, 'consumer');
  const officialEditorDir = join(COMPOSER_ROOT, 'editor');
  const officialHostDir = join(COMPOSER_ROOT, 'action');

  // --- Provider Phase ---
  cpSync(providerSourceDir, providerSrcCopy, { recursive: true });

  const providerAppJsonPath = join(providerSrcCopy, 'app.json');
  const providerBuild = await buildApp({
    appJsonPath: providerAppJsonPath,
    workDir: providerWorkDir,
    pluginDirs: {
      'draft-inspector-view': providerSrcCopy,
    },
  });
  const providerInit = initHello({
    dbPath,
    workDir: providerBuild.workDir,
    allowedOrigins: providerBuild.lock.app.domains,
  });

  const builtPreviewExport = await buildPackageExport({
    pluginDir: providerSrcCopy,
    exportName: 'previewView',
    target: 'workerd',
  });
  publishExport({
    dbPath,
    workDir: publishedArtifactDir,
    item: builtPreviewExport,
    providerAppId: providerBuild.lock.app.id,
  });

  // Physically delete the provider source copy before consumer assembly/build.
  rmSync(providerSrcCopy, { recursive: true, force: true });
  const providerSourceCopyRemovedBeforeConsumerBuild = !existsSync(providerSrcCopy);
  if (!providerSourceCopyRemovedBeforeConsumerBuild) {
    throw new Error(`assembleComposerSwap: failed to remove ${providerSrcCopy} before consumer build`);
  }

  // --- Consumer Phase ---
  const publishedPreviewView = readPublishedExport({
    dbPath,
    packageId: 'draft-inspector-view',
    version: '1.0.0',
    exportName: 'previewView',
    artifactDir: publishedArtifactDir,
  });

  const effectiveOrigin = opts?.origin ?? DEFAULT_CONSUMER_ORIGIN;
  const dshKernelPin = getPinnedDshKernel();
  const consumerAppJsonPath = join(ownedRunDir, 'consumer-app.resolved.json');
  const consumerAppDecl = {
    schemaVersion: 1,
    id: 'dsh-composer-swap-consumer',
    name: 'dsh-composer-swap-consumer',
    environment: 'local',
    domains: [effectiveOrigin],
    dshKernel: dshKernelPin,
    plugins: [
      { id: 'dsh-composer-swap-shell', version: '1.0.0', exports: ['shell', 'client'] },
      { id: 'dsh-official-composer-editor', version: '1.0.0', exports: ['view'] },
      { id: 'dsh-official-composer-host', version: '1.0.0', exports: ['host'] },
    ],
    assembledExports: [
      {
        packageId: 'draft-inspector-view',
        version: '1.0.0',
        exportName: 'previewView',
        asRole: 'view',
        viewId: 'foreign-draft-inspector',
        viewLabel: '草稿检查视图 (外部 App)',
      },
    ],
    views: {
      default: 'official-composer',
      items: [
        {
          id: 'official-composer',
          label: '官版输入组件',
          plugin: 'dsh-official-composer-editor',
          export: 'view',
        },
        {
          id: 'foreign-draft-inspector',
          label: '草稿检查视图 (外部 App)',
          plugin: 'draft-inspector-view',
          export: 'previewView',
        },
      ],
    },
  };
  writeFileSync(consumerAppJsonPath, `${JSON.stringify(consumerAppDecl, null, 2)}\n`, 'utf8');

  const consumerBuild = await buildApp({
    appJsonPath: consumerAppJsonPath,
    workDir: consumerWorkDir,
    pluginDirs: {
      'dsh-composer-swap-shell': consumerShellDir,
      'dsh-official-composer-editor': officialEditorDir,
      'dsh-official-composer-host': officialHostDir,
    },
    publishedExports: [publishedPreviewView],
  });

  prepareDshKernel({
    dbPath,
    workDir: consumerBuild.workDir,
    version: dshKernelPin.version,
  });
  const consumerInit = initHello({
    dbPath,
    workDir: consumerBuild.workDir,
    allowedOrigins: [effectiveOrigin],
  });

  // `startDevServer({ dbPath, workDir: consumerWorkDir })` verifies every active
  // release in `catalog.sqlite` against `workDir/artifacts/<hex>`. Copy the
  // provider's content-addressed artifacts into `consumerWorkDir/artifacts` after
  // the consumer build so both releases verify cleanly from `consumerWorkDir`.
  cpSync(join(providerWorkDir, 'artifacts'), join(consumerWorkDir, 'artifacts'), {
    recursive: true,
  });

  return {
    ownedRunDir,
    dbPath,
    providerAppId: providerBuild.lock.app.id,
    providerReleaseId: providerInit.releaseId,
    providerPackageId: publishedPreviewView.packageId,
    providerExportName: publishedPreviewView.exportName,
    providerExportDigest: publishedPreviewView.artifactDigest,
    providerSourceCopyRemovedBeforeConsumerBuild,
    consumerAppId: consumerBuild.lock.app.id,
    consumerReleaseId: consumerInit.releaseId,
    consumerWorkDir: consumerBuild.workDir,
    kernelIdentity: consumerBuild.lock.kernelIdentity ?? consumerBuild.lock.dshKernel ?? null,
    views: consumerBuild.lock.views ?? null,
    cleanup,
  };
}
