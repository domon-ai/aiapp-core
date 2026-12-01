/**
 * Shared contract types & constants for `official-web-profile-adapter`.
 *
 * Boundary note:
 * This package is an `aiapp-core` reference harness adapter layer sharing the
 * pinned `dsh-v0.2.2-rc.4` 6-layer Web profile denominator. It is NOT an
 * official DSH runtime compatibility claim.
 */

export const ADAPTER_PACKAGE_ID = 'official-web-profile-adapter' as const;
export const ADAPTER_BOUNDARY = 'reference-harness' as const;

export const WEB_PROFILE_VIEWS_SCRIPT_ID = 'aiapp-views' as const;
export const WEB_PROFILE_DEFAULT_VIEW_ID = 'web-profile' as const;
export const WEB_PROFILE_DEFAULT_VIEW_ALIASES = [
  WEB_PROFILE_DEFAULT_VIEW_ID,
  'web-profile-view',
] as const;
export const WEB_PROFILE_INVENTORY_VIEW_ID = 'inventory-summary' as const;
export const WEB_PROFILE_CONFIG_VIEW_ID = 'web-profile-config' as const;
export const WEB_PROFILE_CONFIG_VIEW_ALIASES = [
  WEB_PROFILE_INVENTORY_VIEW_ID,
  WEB_PROFILE_CONFIG_VIEW_ID,
  'profile-config',
] as const;
export const DEFAULT_WEB_PROFILE_HOST_ENDPOINT = '/host/analyzeComposerDraft' as const;

export const WEB_PROFILE_READY_EVENT = 'aiapp:web-profile:ready' as const;
export const WEB_PROFILE_ERROR_EVENT = 'aiapp:web-profile:error' as const;

export interface InventoryLayerSummary {
  id: string;
  layerName: string;
  upstreamPath?: string;
  ruleCount?: number;
}

export interface InventoryAnnotatedRow {
  id: string;
  name?: string;
  packageName?: string;
  openAt?: string;
  status?: string;
  tag?: string;
  offlineExcluded?: boolean;
  reason?: string;
}

export interface OfficialWebInventorySummary {
  layers: InventoryLayerSummary[];
  totalEffectiveRows: number;
  counts: {
    active: number;
    deferred: number;
    disabled: number;
    offlineExcluded: number;
  };
  sessionQuerySqliteTag: string;
  rows?: InventoryAnnotatedRow[];
}

export interface WebProfileConfigPayload {
  schemaVersion: 1;
  adapterId: typeof ADAPTER_PACKAGE_ID;
  adapterBoundary: typeof ADAPTER_BOUNDARY;
  officialCompatibilityClaim: false;
  upstreamTag: string;
  upstreamCommit: string;
  inventory: OfficialWebInventorySummary;
  hostEndpoint?: string;
}

export interface WebProfileViewManifestItem {
  id: string;
  label: string;
  url: string;
}

export interface WebProfileViewManifest {
  default: string;
  items: WebProfileViewManifestItem[];
}

export interface WebProfileServerTimingIdentity {
  releaseId?: string;
  hostInterfaceVersion?: string;
}

/**
 * DOM element handle type that resolves to `HTMLElement` when DOM lib is active
 * and falls back to `object` in Node-only `tsc --noEmit` compilations.
 */
export type AdapterHtmlElement = typeof globalThis extends {
  HTMLElement: new (...args: never[]) => infer E;
}
  ? E
  : object;

export interface WebProfileClientMountContext {
  staticShellEl: AdapterHtmlElement | null;
  mountEl: AdapterHtmlElement;
  viewItem: WebProfileViewManifestItem;
  config?: WebProfileConfigPayload;
  inventory?: OfficialWebInventorySummary;
  deferredUrls: Record<string, string>;
  identity: WebProfileServerTimingIdentity;
  hostEndpoint: string;
  invokeHost: (servicePath: string, payload: unknown, signal?: AbortSignal) => Promise<Response>;
  adapterBoundary: typeof ADAPTER_BOUNDARY;
}

export interface MountedWebProfileViewHandle {
  unmount: () => void;
  ctx?: unknown;
  getDraftText?: () => string;
}

export type WebProfileViewMountFn = (
  rootEl: AdapterHtmlElement,
  context: WebProfileClientMountContext,
) => Promise<MountedWebProfileViewHandle> | MountedWebProfileViewHandle;

export interface WebProfileViewModule {
  mountWebProfileView?: WebProfileViewMountFn;
  mountOfficialWebProfileView?: (
    rootEl: AdapterHtmlElement,
    options: {
      inventory?: OfficialWebInventorySummary;
      hostEndpoint?: string;
      config?: WebProfileConfigPayload;
    },
  ) => Promise<MountedWebProfileViewHandle> | MountedWebProfileViewHandle;
  mount?: WebProfileViewMountFn;
  default?: WebProfileViewMountFn;
}

export interface WebProfileConfigModule {
  PUBLIC_INVENTORY_SUMMARY?: OfficialWebInventorySummary;
  getPublicInventorySummary?: () => OfficialWebInventorySummary;
  WEB_PROFILE_CONFIG?: WebProfileConfigPayload;
  getWebProfileConfig?: () => WebProfileConfigPayload;
  default?:
    | WebProfileConfigPayload
    | OfficialWebInventorySummary
    | (() => WebProfileConfigPayload | OfficialWebInventorySummary);
}

export type WebProfileBootPhase = 'pending' | 'loading' | 'view-ready' | 'view-error';

export type WebProfileBootErrorStage =
  | 'preflight'
  | 'manifest'
  | 'config-load'
  | 'view-load'
  | 'view-mount';

export type WebProfileBootErrorCode =
  | 'MISSING_MOUNT_ELEMENT'
  | 'MISSING_VIEWS_MANIFEST'
  | 'MALFORMED_VIEWS_MANIFEST'
  | 'MISSING_VIEW_ENTRY'
  | 'CONFIG_LOAD_FAILED'
  | 'VIEW_LOAD_FAILED'
  | 'VIEW_EXPORT_MISSING'
  | 'VIEW_MOUNT_FAILED';

export interface WebProfileBootErrorRecord {
  code: WebProfileBootErrorCode;
  stage: WebProfileBootErrorStage;
  message: string;
  attempt: number;
  targetUrl: string | null;
  timestamp: string;
}

export interface WebProfileBootDiagnostics {
  adapterId: typeof ADAPTER_PACKAGE_ID;
  adapterBoundary: typeof ADAPTER_BOUNDARY;
  officialCompatibilityClaim: false;
  phase: WebProfileBootPhase;
  attempt: number;
  selectedView: WebProfileViewManifestItem | null;
  selectedConfig: WebProfileViewManifestItem | null;
  loadedFromDemoEndpoints: false;
  lastError: WebProfileBootErrorRecord | null;
  history: WebProfileBootErrorRecord[];
  retry: () => Promise<MountedWebProfileViewHandle | null>;
}

declare global {
  interface Window {
    __OFFICIAL_WEB_INVENTORY__?: OfficialWebInventorySummary;
    __OFFICIAL_WEB_VIEW_HANDLE__?: MountedWebProfileViewHandle;
    __AIAPP_WEB_PROFILE_CONFIG__?: WebProfileConfigPayload;
    __AIAPP_WEB_PROFILE_DIAGNOSTICS__?: WebProfileBootDiagnostics;
  }
}
