/**
 * Black-box helpers for cross-app composition E2E acceptance (Scenario 8).
 *
 * Kept self-contained under `tests/helpers/crossApp.ts` so it never collides
 * with other test helper modules.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const repoRoot: string = fileURLToPath(new URL('../../', import.meta.url));

export function crossAppProviderPkgDir(variant: 'b1' | 'b2'): string {
  return join(repoRoot, 'examples', 'cross-app', 'hello-provider', `pkg-${variant}`);
}

export function crossAppProviderAppJson(variant: 'b1' | 'b2'): string {
  return join(repoRoot, 'examples', 'cross-app', 'hello-provider', `app-${variant}.json`);
}

export function crossAppPeerPluginDir(): string {
  return join(repoRoot, 'examples', 'cross-app', 'hello-peer', 'plugin');
}

export function crossAppPeerAppJson(): string {
  return join(repoRoot, 'examples', 'cross-app', 'hello-peer', 'app.json');
}

export interface PublishedExportInput {
  sourceKind: 'local';
  packageId: string;
  version: string;
  exportName: string;
  exportKind: 'shell' | 'client' | 'host' | 'view' | 'library';
  interfaceVersion: number | null;
  artifactDigest: string;
  mediaType: string;
  byteSize: number;
  dependencies: Array<{ packageId: string; version: string; exportName: string }>;
  bytes: Buffer;
}

export interface CrossAppLockArtifact {
  role: string;
  digest: string;
  mediaType?: string;
  byteSize?: number;
  [key: string]: unknown;
}

export interface CrossAppCompositionLock {
  artifacts?: CrossAppLockArtifact[];
  plugins?: Array<{
    id: string;
    version: string;
    selectedExports?: string[];
    [key: string]: unknown;
  }>;
  hostInterfaceVersion?: number | null;
  serviceRefs?: Array<{
    alias: string;
    providerAppId: string;
    exportName: string;
    interfaceVersion: number;
  }>;
  exportDeps?: Array<{
    sourceKind: 'local';
    packageId: string;
    version: string;
    exportName: string;
    exportKind: string;
    scope: 'static' | 'host';
    artifactDigest: string;
    direct: boolean;
  }>;
  [key: string]: unknown;
}

export interface LoaderGatewayStats {
  loaderGets: number;
  loaderBinds: number;
  codeFetches: number;
  boundKeys: string[];
  businessDispatches?: number;
  unregisteredRejects?: number;
  contractViolations?: number;
  digestFailures?: number;
  lastDispatchAudit?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface SyntheticUser {
  id: string;
  scopes: string[];
}

export interface CrossAppScenario {
  root: string;
  workDir: string;
  dbPath: string;
  providerB1AppJson: string;
  providerB2AppJson: string;
  peerAppJson: string;
  providerOrigin: string;
  peerOrigin: string;
  providerPort: number;
  peerPort: number;
}

function rewriteAppDomains(srcPath: string, dstPath: string, origin: string): void {
  const parsed = JSON.parse(readFileSync(srcPath, 'utf8')) as Record<string, unknown>;
  const updated = { ...parsed, domains: [origin] };
  writeFileSync(dstPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
}

export function makeCrossAppScenario(
  name: string,
  providerPort: number,
  peerPort: number,
): CrossAppScenario {
  const root = mkdtempSync(join(tmpdir(), `aiapp-cross-${name}-`));
  const workDir = join(root, 'work');
  mkdirSync(workDir, { recursive: true });
  const dbPath = join(root, 'catalog.sqlite');
  const providerOrigin = `http://127.0.0.1:${providerPort}`;
  const peerOrigin = `http://127.0.0.1:${peerPort}`;

  const providerB1AppJson = join(root, 'provider-b1.app.json');
  const providerB2AppJson = join(root, 'provider-b2.app.json');
  const peerAppJson = join(root, 'peer.app.json');

  rewriteAppDomains(crossAppProviderAppJson('b1'), providerB1AppJson, providerOrigin);
  rewriteAppDomains(crossAppProviderAppJson('b2'), providerB2AppJson, providerOrigin);
  rewriteAppDomains(crossAppPeerAppJson(), peerAppJson, peerOrigin);

  return {
    root,
    workDir,
    dbPath,
    providerB1AppJson,
    providerB2AppJson,
    peerAppJson,
    providerOrigin,
    peerOrigin,
    providerPort,
    peerPort,
  };
}

export function cleanupCrossAppScenario(scenario: CrossAppScenario | undefined): void {
  if (scenario) {
    rmSync(scenario.root, { recursive: true, force: true });
  }
}

export function normalizeDigest(digest: string): string {
  return digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
}

export function digestOfBytes(bytes: Buffer | string): string {
  const hex = createHash('sha256').update(bytes).digest('hex');
  return `sha256:${hex}`;
}

export function digestOfJson(value: unknown): string {
  return digestOfBytes(JSON.stringify(value));
}

export function artifactDigestForRole(lock: CrossAppCompositionLock, role: string): string | undefined {
  return lock.artifacts?.find((a) => a.role === role)?.digest;
}

async function importKernel(relativePath: string): Promise<Record<string, unknown>> {
  return (await import(pathToFileURL(join(repoRoot, relativePath)).href)) as Record<string, unknown>;
}

function getFn<T>(mod: Record<string, unknown>, name: string, file: string): T {
  const fn = mod[name];
  if (typeof fn !== 'function') {
    throw new TypeError(`${file} 未导出函数 ${name}（实际类型：${typeof fn}）`);
  }
  return fn as T;
}

export async function loadCrossAppBuild() {
  const file = 'src/build/index.ts';
  const mod = await importKernel(file);
  return {
    buildApp: getFn<
      (opts: {
        appJsonPath: string;
        workDir: string;
        pluginDirs: Record<string, string>;
        publishedExports?: PublishedExportInput[];
      }) => Promise<{ releaseId: string; lock: CrossAppCompositionLock; workDir: string }>
    >(mod, 'buildApp', file),
    buildPackageExport: getFn<
      (opts: {
        pluginDir: string;
        exportName: string;
        publishedDeps?: PublishedExportInput[];
      }) => Promise<PublishedExportInput>
    >(mod, 'buildPackageExport', file),
  };
}

export async function loadCrossAppControl() {
  const ctrlFile = 'src/control/index.ts';
  const relFile = 'src/control/release-admin.ts';
  const ctrlMod = await importKernel(ctrlFile);
  const relMod = await importKernel(relFile);
  return {
    initHello: getFn<
      (opts: {
        dbPath: string;
        workDir: string;
        allowedOrigins: string[];
      }) => { releaseId: string; releaseCreated: boolean; entriesRegistered: string[] }
    >(ctrlMod, 'initHello', ctrlFile),
    publishExport: getFn<
      (opts: {
        dbPath: string;
        workDir: string;
        item: PublishedExportInput;
        providerAppId?: string;
        busyTimeoutMs?: number;
      }) => { created: boolean; artifactDigest: string }
    >(ctrlMod, 'publishExport', ctrlFile),
    readPublishedExport: getFn<
      (opts: {
        dbPath: string;
        workDir: string;
        packageId: string;
        version: string;
        exportName: string;
      }) => PublishedExportInput
    >(ctrlMod, 'readPublishedExport', ctrlFile),
    prepareActivation: getFn<
      (opts: {
        dbPath: string;
        workDir: string;
        appId: string;
        environment: string;
        targetReleaseId?: string;
      }) => {
        expectedReleaseGeneration: number;
        targetReleaseId: string;
      }
    >(relMod, 'prepareActivation', relFile),
    activateRelease: getFn<
      (opts: {
        dbPath: string;
        workDir: string;
        appId: string;
        environment: string;
        targetReleaseId: string;
        expectedReleaseGeneration: number;
      }) => {
        releaseGeneration: number;
        activeReleaseId: string;
      }
    >(relMod, 'activateRelease', relFile),
  };
}

export async function loadCrossAppIdentity() {
  const file = 'src/runtime/identity.ts';
  const mod = await importKernel(file);
  return {
    mintSyntheticSessionToken: getFn<
      (user: SyntheticUser, secret?: string) => string
    >(mod, 'mintSyntheticSessionToken', file),
    verifySyntheticSessionToken: getFn<
      (token: string, secret?: string) => SyntheticUser | null
    >(mod, 'verifySyntheticSessionToken', file),
  };
}

export async function loadCrossAppLauncher() {
  const file = 'src/launcher/index.ts';
  const mod = await importKernel(file);
  return {
    launchDev: getFn<
      (opts: {
        dbPath: string;
        workDir: string;
        ports?: number[];
        syntheticAuthSecret?: string;
      }) => Promise<{
        entries: Array<{
          origin: string;
          port: number;
          close(): Promise<void>;
          stats(): Record<string, unknown>;
        }>;
        canonicalOrigin: string | null;
        registeredOrigins: string[];
        gatewayStats(): LoaderGatewayStats;
        close(): Promise<void>;
      }>
    >(mod, 'launchDev', file),
  };
}
