import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type {
  BuildModule,
  CatalogModule,
  ControlModule,
  EntryAdminModule,
  ExportsAdminModule,
  IdentityModule,
  KernelAdminModule,
  LauncherModule,
  ReleaseAdminModule,
  ServerModule,
} from './contracts.js';

/** Repository root, derived from this file's location (tests/helpers -> root). */
export const repoRoot: string = fileURLToPath(new URL('../../', import.meta.url));

export function exampleFullAppJson(): string {
  return join(repoRoot, 'examples', 'hello', 'app.json');
}

export function shellOnlyFixtureJson(): string {
  return join(repoRoot, 'tests', 'fixtures', 'hello-shell-only.json');
}

export function helloPluginDir(): string {
  return join(repoRoot, 'examples', 'hello', 'plugin');
}

export function exampleVariantAppJson(variant: 'r2' | 'r3'): string {
  return join(repoRoot, 'examples', 'hello', 'variants', variant, 'app.json');
}

export function exampleVariantPluginDir(variant: 'r2' | 'r3'): string {
  return join(repoRoot, 'examples', 'hello', 'variants', variant, 'plugin');
}

export function exampleViewsAppJson(): string {
  return join(repoRoot, 'examples', 'hello', 'views.app.json');
}

export function exampleViewsPluginDirs(): Record<string, string> {
  return {
    'hello-plugin': helloPluginDir(),
    'hello-view-host': join(repoRoot, 'examples', 'hello', 'plugins', 'view-host'),
    'hello-view-alpha': join(repoRoot, 'examples', 'hello', 'plugins', 'view-alpha'),
    'hello-view-beta': join(repoRoot, 'examples', 'hello', 'plugins', 'view-beta'),
    'hello-view-broken': join(repoRoot, 'examples', 'hello', 'plugins', 'view-broken'),
  };
}

function kernelFileUrl(relativePath: string): string {
  return pathToFileURL(join(repoRoot, relativePath)).href;
}

async function importKernelModule(relativePath: string): Promise<Record<string, unknown>> {
  return (await import(kernelFileUrl(relativePath))) as Record<string, unknown>;
}

function exportFunction(mod: Record<string, unknown>, name: string, file: string): unknown {
  const direct = mod[name];
  if (typeof direct === 'function') {
    return direct;
  }
  const fallback = mod['default'];
  if (
    fallback !== null &&
    typeof fallback === 'object' &&
    typeof (fallback as Record<string, unknown>)[name] === 'function'
  ) {
    return (fallback as Record<string, unknown>)[name];
  }
  throw new TypeError(`${file} 未导出函数 ${name}（实际类型：${typeof direct}）`);
}

export async function loadBuildModule(): Promise<BuildModule> {
  const file = 'src/build/index.ts';
  const mod = await importKernelModule(file);
  const buildPackageExport =
    typeof mod['buildPackageExport'] === 'function'
      ? (mod['buildPackageExport'] as BuildModule['buildPackageExport'])
      : (() => {
          throw new TypeError(`${file} 未导出函数 buildPackageExport`);
        });
  return {
    buildApp: exportFunction(mod, 'buildApp', file) as BuildModule['buildApp'],
    buildPackageExport,
  };
}

export async function loadControlModule(): Promise<ControlModule> {
  const file = 'src/control/index.ts';
  const mod = await importKernelModule(file);
  return {
    initHello: exportFunction(mod, 'initHello', file) as ControlModule['initHello'],
    adminReadState: exportFunction(mod, 'adminReadState', file) as ControlModule['adminReadState'],
  };
}

export async function loadCatalogModule(): Promise<CatalogModule> {
  const file = 'src/runtime/catalog.ts';
  const mod = await importKernelModule(file);
  return {
    openRuntimeReadOnly: exportFunction(
      mod,
      'openRuntimeReadOnly',
      file,
    ) as CatalogModule['openRuntimeReadOnly'],
  };
}

export async function loadServerModule(): Promise<ServerModule> {
  const file = 'src/runtime/server.ts';
  const mod = await importKernelModule(file);
  return {
    startDevServer: exportFunction(mod, 'startDevServer', file) as ServerModule['startDevServer'],
  };
}

// ---------------------------------------------------------------------------
// Entry administration (formal bind/revoke/list interface)
// ---------------------------------------------------------------------------

/**
 * Contracted location of the formal entry admin interface
 * (src/control/entry-admin.ts). The in-flight implementation may temporarily
 * expose the same functions from src/control/index.ts (the CLI wrapper
 * already imports them from there); both are accepted, entry-admin.ts first.
 */
const ENTRY_ADMIN_CANDIDATE_FILES = ['src/control/entry-admin.ts', 'src/control/index.ts'];

/**
 * Load the formal entry admin functions. Throws a descriptive error when no
 * candidate module exports them yet (the acceptance suite stays red in that
 * case instead of silently skipping).
 */
export async function loadEntryAdminModule(): Promise<EntryAdminModule> {
  const problems: string[] = [];
  for (const file of ENTRY_ADMIN_CANDIDATE_FILES) {
    const abs = join(repoRoot, file);
    if (!existsSync(abs)) {
      problems.push(`${file}: 文件不存在`);
      continue;
    }
    try {
      const mod = await importKernelModule(file);
      return {
        bindEntry: exportFunction(mod, 'bindEntry', file) as EntryAdminModule['bindEntry'],
        revokeEntry: exportFunction(mod, 'revokeEntry', file) as EntryAdminModule['revokeEntry'],
        listEntries: exportFunction(mod, 'listEntries', file) as EntryAdminModule['listEntries'],
      };
    } catch (err) {
      problems.push(`${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(
    `entry-admin 接口尚未落地（按契约应提供 bindEntry/revokeEntry/listEntries）：\n  - ${problems.join('\n  - ')}`,
  );
}

/**
 * Path of the entry-admin CLI wrapper (scripts/entry-admin.ts), or undefined
 * when the main session has not wired it yet.
 */
export function entryAdminCliPath(): string | undefined {
  const rel = 'scripts/entry-admin.ts';
  return existsSync(join(repoRoot, rel)) ? join(repoRoot, rel) : undefined;
}

// ---------------------------------------------------------------------------
// Release administration (formal status/prepare/activate/revoke interface)
// ---------------------------------------------------------------------------

const RELEASE_ADMIN_CANDIDATE_FILES = ['src/control/release-admin.ts', 'src/control/index.ts'];

export async function loadReleaseAdminModule(): Promise<ReleaseAdminModule> {
  const problems: string[] = [];
  for (const file of RELEASE_ADMIN_CANDIDATE_FILES) {
    const abs = join(repoRoot, file);
    if (!existsSync(abs)) {
      problems.push(`${file}: 文件不存在`);
      continue;
    }
    try {
      const mod = await importKernelModule(file);
      return {
        getReleaseStatus: exportFunction(mod, 'getReleaseStatus', file) as ReleaseAdminModule['getReleaseStatus'],
        prepareActivation: exportFunction(mod, 'prepareActivation', file) as ReleaseAdminModule['prepareActivation'],
        activateRelease: exportFunction(mod, 'activateRelease', file) as ReleaseAdminModule['activateRelease'],
        revokeRelease: exportFunction(mod, 'revokeRelease', file) as ReleaseAdminModule['revokeRelease'],
        ReleaseGenerationConflict: mod['ReleaseGenerationConflict'] as ReleaseAdminModule['ReleaseGenerationConflict'],
        ReleaseLockTimeoutError: mod['ReleaseLockTimeoutError'] as ReleaseAdminModule['ReleaseLockTimeoutError'],
      };
    } catch (err) {
      problems.push(`${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(
    `release-admin 接口尚未落地：\n  - ${problems.join('\n  - ')}`,
  );
}

export function releaseAdminCliPath(): string {
  const rel = 'scripts/release-admin.ts';
  const abs = join(repoRoot, rel);
  if (!existsSync(abs)) {
    throw new Error('scripts/release-admin.ts 不存在');
  }
  return abs;
}

// ---------------------------------------------------------------------------
// Launcher (one-call dev-server startup for all entry ports)
// ---------------------------------------------------------------------------

const LAUNCHER_CANDIDATE_FILES = ['src/launcher/index.ts', 'src/launcher.ts'];

/**
 * Try to load E's launcher (launchDev). Resolves undefined when the module is
 * not landed yet; callers fall back to looping startDevServer (the documented
 * equivalent developer path).
 */
export async function tryLoadLauncherModule(): Promise<LauncherModule | undefined> {
  for (const file of LAUNCHER_CANDIDATE_FILES) {
    if (!existsSync(join(repoRoot, file))) continue;
    try {
      const mod = await importKernelModule(file);
      return { launchDev: exportFunction(mod, 'launchDev', file) as LauncherModule['launchDev'] };
    } catch {
      // Candidate present but not usable yet; treat as not landed.
    }
  }
  return undefined;
}

export function crossAppDir(...segments: string[]): string {
  return join(repoRoot, 'examples', 'cross-app', ...segments);
}

const EXPORTS_ADMIN_CANDIDATE_FILES = ['src/control/exports-admin.ts', 'src/control/index.ts'];

export async function loadExportsAdminModule(): Promise<ExportsAdminModule> {
  const problems: string[] = [];
  for (const file of EXPORTS_ADMIN_CANDIDATE_FILES) {
    const abs = join(repoRoot, file);
    if (!existsSync(abs)) {
      problems.push(`${file}: 文件不存在`);
      continue;
    }
    try {
      const mod = await importKernelModule(file);
      return {
        publishExport: exportFunction(mod, 'publishExport', file) as ExportsAdminModule['publishExport'],
        readPublishedExport: exportFunction(
          mod,
          'readPublishedExport',
          file,
        ) as ExportsAdminModule['readPublishedExport'],
        revokePublishedExport: exportFunction(
          mod,
          'revokePublishedExport',
          file,
        ) as ExportsAdminModule['revokePublishedExport'],
        revokeAppService: exportFunction(mod, 'revokeAppService', file) as ExportsAdminModule['revokeAppService'],
      };
    } catch (err) {
      problems.push(`${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`exports-admin 接口尚未落地：\n  - ${problems.join('\n  - ')}`);
}

const IDENTITY_CANDIDATE_FILES = ['src/runtime/identity.ts', 'src/runtime/entry.ts'];

export async function loadKernelAdminModule(): Promise<KernelAdminModule> {
  const file = 'src/control/kernel-admin.ts';
  const mod = await importKernelModule(file);
  const supported = mod['SUPPORTED_DSH_KERNELS'];
  if (!Array.isArray(supported)) {
    throw new TypeError(`${file} 未导出 SUPPORTED_DSH_KERNELS`);
  }
  return {
    SUPPORTED_DSH_KERNELS: supported as KernelAdminModule['SUPPORTED_DSH_KERNELS'],
    prepareDshKernel: exportFunction(
      mod,
      'prepareDshKernel',
      file,
    ) as KernelAdminModule['prepareDshKernel'],
    readDshKernelBase: exportFunction(
      mod,
      'readDshKernelBase',
      file,
    ) as KernelAdminModule['readDshKernelBase'],
  };
}

export async function loadIdentityModule(): Promise<IdentityModule> {
  const problems: string[] = [];
  for (const file of IDENTITY_CANDIDATE_FILES) {
    const abs = join(repoRoot, file);
    if (!existsSync(abs)) {
      problems.push(`${file}: 文件不存在`);
      continue;
    }
    try {
      const mod = await importKernelModule(file);
      const secret = mod['DEFAULT_LOCAL_SYNTHETIC_SECRET'];
      if (typeof secret !== 'string' || secret.length === 0) {
        throw new TypeError(`${file} 未导出 DEFAULT_LOCAL_SYNTHETIC_SECRET`);
      }
      return {
        DEFAULT_LOCAL_SYNTHETIC_SECRET: secret,
        mintSyntheticSessionToken: exportFunction(
          mod,
          'mintSyntheticSessionToken',
          file,
        ) as IdentityModule['mintSyntheticSessionToken'],
        verifySyntheticSessionToken: exportFunction(
          mod,
          'verifySyntheticSessionToken',
          file,
        ) as IdentityModule['verifySyntheticSessionToken'],
      };
    } catch (err) {
      problems.push(`${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`identity 接口尚未落地：\n  - ${problems.join('\n  - ')}`);
}
