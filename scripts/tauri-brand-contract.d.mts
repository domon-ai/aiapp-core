export const TAURI_BRAND_PROFILE_KIND: 'aiapp-tauri-brand-profile/1';
export const TAURI_DOWNLOAD_MANIFEST_KIND: 'aiapp-tauri-download-manifest/1';

export type TauriPlatformId =
  | 'darwin-aarch64'
  | 'darwin-x86_64'
  | 'windows-x86_64'
  | 'windows-aarch64'
  | 'linux-x86_64-appimage'
  | 'linux-x86_64-deb';

export type TauriPlatformOs = 'macos' | 'windows' | 'linux';
export type TauriPlatformArch = 'aarch64' | 'x86_64';
export type TauriArtifactFormat = 'dmg' | 'app.tar.gz' | 'msi' | 'exe' | 'AppImage' | 'deb';
export type TauriFrontendMode = 'local-dist' | 'remote-url';
export type TauriBrandEnv = 'prod' | 'dev';

export interface TauriPlatformSpec {
  readonly platform: TauriPlatformId;
  readonly os: TauriPlatformOs;
  readonly arch: TauriPlatformArch;
  readonly format: TauriArtifactFormat;
  readonly allowedFormats: readonly TauriArtifactFormat[];
  readonly label: string;
  readonly archToken: string;
}

export const TAURI_PLATFORM_SPECS: Readonly<Record<TauriPlatformId, TauriPlatformSpec>>;
export const TAURI_PLATFORM_IDS: readonly TauriPlatformId[];

export interface TauriBrandWindowConfig {
  readonly title: string;
  readonly width: number;
  readonly height: number;
  readonly minWidth?: number;
  readonly minHeight?: number;
}

export interface TauriBrandUrls {
  readonly prod: string;
  readonly dev: string;
}

export interface TauriBrandTheme {
  readonly primary: string;
  readonly backgroundLight: string;
  readonly backgroundDark: string;
  readonly accent: string;
  readonly link: string;
}

export interface TauriBrandBundleConfig {
  readonly active: boolean;
  readonly targets: 'all' | readonly string[];
  readonly category: string;
  readonly shortDescription: string;
  readonly longDescription: string;
  readonly copyright: string;
}

export interface TauriBrandIconsConfig {
  readonly dir: string;
  readonly files: readonly string[];
  readonly svg?: string;
}

export interface TauriBrandReleaseConfig {
  readonly githubRepo: string;
  readonly downloadBaseUrl: string;
  readonly manifestFilename: string;
}

export interface TauriBrandProfile {
  readonly kind: typeof TAURI_BRAND_PROFILE_KIND;
  readonly id: string;
  readonly productName: string;
  readonly displayName: string;
  readonly identifier: string;
  readonly frontendMode: TauriFrontendMode;
  readonly window: TauriBrandWindowConfig;
  readonly urls: TauriBrandUrls;
  readonly theme: TauriBrandTheme;
  readonly bundle: TauriBrandBundleConfig;
  readonly icons: TauriBrandIconsConfig;
  readonly release: TauriBrandReleaseConfig;
}

export interface TauriBrandMergeOptions {
  readonly version?: string;
  readonly env?: TauriBrandEnv;
  readonly urlOverride?: string;
  readonly productNameOverride?: string;
  readonly identifierOverride?: string;
  readonly bundleActive?: boolean;
  readonly iconPathPrefix?: string;
}

export interface MergedTauriWindowConfig {
  readonly title: string;
  readonly width: number;
  readonly height: number;
  readonly minWidth?: number;
  readonly minHeight?: number;
  readonly url?: string;
  readonly [key: string]: unknown;
}

export interface MergedTauriConfig {
  readonly $schema: string;
  readonly productName: string;
  readonly version: string;
  readonly identifier: string;
  readonly build: {
    readonly frontendDist: string;
    readonly devUrl: string;
    readonly [key: string]: unknown;
  };
  readonly app: {
    readonly withGlobalTauri: boolean;
    readonly windows: readonly MergedTauriWindowConfig[];
    readonly [key: string]: unknown;
  };
  readonly bundle: {
    readonly active: boolean;
    readonly targets: 'all' | readonly string[];
    readonly icon: readonly string[];
    readonly category: string;
    readonly shortDescription: string;
    readonly longDescription: string;
    readonly copyright: string;
    readonly [key: string]: unknown;
  };
}

export interface TauriDownloadArtifact {
  readonly platform: TauriPlatformId;
  readonly os: TauriPlatformOs;
  readonly arch: TauriPlatformArch;
  readonly format: TauriArtifactFormat;
  readonly label: string;
  readonly filename: string;
  readonly url: string;
  readonly sha256: string;
  readonly size: number;
}

export interface TauriDownloadManifest {
  readonly kind: typeof TAURI_DOWNLOAD_MANIFEST_KIND;
  readonly brandId: string;
  readonly productName: string;
  readonly displayName: string;
  readonly identifier: string;
  readonly version: string;
  readonly releaseTag: string;
  readonly releasedAt: string;
  readonly appUrl: string;
  readonly checksumsUrl?: string;
  readonly platforms: Readonly<Partial<Record<TauriPlatformId, TauriDownloadArtifact>>>;
}

export interface TauriDownloadArtifactInput {
  readonly platform: TauriPlatformId;
  readonly filename?: string;
  readonly format?: TauriArtifactFormat;
  readonly label?: string;
  readonly url?: string;
  readonly sha256: string;
  readonly size: number;
}

export interface BuildTauriDownloadManifestArgs {
  readonly profile: TauriBrandProfile;
  readonly version: string;
  readonly releaseTag?: string;
  readonly releasedAt?: string;
  readonly downloadBaseUrl?: string;
  readonly appUrl?: string;
  readonly checksumsUrl?: string;
  readonly artifacts: readonly TauriDownloadArtifactInput[];
}

export class TauriBrandContractError extends Error {
  constructor(message: string);
}

export function validateProfileId(profileId: unknown, where?: string): string;
export function parseTauriBrandProfile(input: unknown, where?: string): TauriBrandProfile;
export function parseTauriBrandProfileJson(raw: string, where?: string): TauriBrandProfile;
export function listTauriBrandProfiles(brandsDir: string): string[];
export function loadTauriBrandProfile(brandsDir: string, profileId: string): TauriBrandProfile;
export function resolveBrandAppUrl(
  profile: TauriBrandProfile,
  options?: { readonly env?: TauriBrandEnv; readonly urlOverride?: string },
): string;
export function mergeTauriBrandConfig(
  baseConfig: unknown,
  profile: TauriBrandProfile,
  options?: TauriBrandMergeOptions,
): MergedTauriConfig;
export function buildDefaultArtifactFilename(
  profile: TauriBrandProfile,
  version: string,
  platformId: TauriPlatformId,
  formatOverride?: TauriArtifactFormat,
): string;
export function parseTauriDownloadManifest(input: unknown, where?: string): TauriDownloadManifest;
export function parseTauriDownloadManifestJson(raw: string, where?: string): TauriDownloadManifest;
export function buildTauriDownloadManifest(args: BuildTauriDownloadManifestArgs): TauriDownloadManifest;
export function formatSha256Sums(manifest: TauriDownloadManifest): string;
export function inferPlatformFromFilename(
  filename: string,
): { readonly platform: TauriPlatformId; readonly format: TauriArtifactFormat } | null;
