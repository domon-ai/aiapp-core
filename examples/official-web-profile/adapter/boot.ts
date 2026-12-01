/**
 * Standard `aiapp-core` browser client export (`official-web-profile-adapter#client`).
 *
 * Responsibilities:
 * - Zero external npm dependencies (cleanly bundled by standard `scripts/build.ts`).
 * - Never statically imports view bundles and never reads standalone demo endpoints.
 * - Reads the builder-injected `#aiapp-views` manifest, defers browser module loading
 *   until after initial paint (matching `react-first-screen` deferred pattern), loads
 *   the optional public summary/config export (`id: "inventory-summary"` or
 *   `"web-profile-config"` / `"profile-config"`) and mounts the selected default view
 *   (`manifest.default`, e.g. `"web-profile"`).
 * - Exposes deterministic failure diagnostics (`window.__AIAPP_WEB_PROFILE_DIAGNOSTICS__`,
 *   `data-view-phase`, `data-boot-error-code`, `data-boot-error-stage`, `#shell-error`,
 *   `#shell-retry-slot`, and `aiapp:web-profile:{ready,error}` CustomEvents) with user-driven
 *   retry recovery (`?retry=<attempt>`) and zero automatic user-action replay.
 *
 * Boundary: reference harness adapter layer only — NOT an official DSH compatibility claim.
 */
import {
  ADAPTER_BOUNDARY,
  ADAPTER_PACKAGE_ID,
  DEFAULT_WEB_PROFILE_HOST_ENDPOINT,
  WEB_PROFILE_CONFIG_VIEW_ALIASES,
  WEB_PROFILE_DEFAULT_VIEW_ALIASES,
  WEB_PROFILE_ERROR_EVENT,
  WEB_PROFILE_READY_EVENT,
  WEB_PROFILE_VIEWS_SCRIPT_ID,
  type MountedWebProfileViewHandle,
  type OfficialWebInventorySummary,
  type WebProfileBootDiagnostics,
  type WebProfileBootErrorCode,
  type WebProfileBootErrorRecord,
  type WebProfileBootErrorStage,
  type WebProfileBootPhase,
  type WebProfileClientMountContext,
  type WebProfileConfigModule,
  type WebProfileConfigPayload,
  type WebProfileServerTimingIdentity,
  type WebProfileViewManifest,
  type WebProfileViewManifestItem,
  type WebProfileViewModule,
} from './types.js';

const MOUNT_ID = 'view-mount';
const STATIC_SHELL_ID = 'static-shell';
const STATUS_ID = 'shell-status';
const ERROR_ID = 'shell-error';
const RETRY_SLOT_ID = 'shell-retry-slot';
const RETRY_BTN_ID = 'shell-retry-btn';

const PAGE_RELEASE_ENTRY = 'aiapppage';
const HOST_INTERFACE_ENTRY = 'aiapphost';
const PAGE_RELEASE_HEADER = 'x-aiapp-page-release';
const HOST_INTERFACE_HEADER = 'x-aiapp-host-interface';

const RETRYABLE_ERROR_CODES: ReadonlySet<WebProfileBootErrorCode> = new Set([
  'CONFIG_LOAD_FAILED',
  'VIEW_LOAD_FAILED',
  'VIEW_EXPORT_MISSING',
  'VIEW_MOUNT_FAILED',
]);

class WebProfileBootError extends Error {
  readonly code: WebProfileBootErrorCode;
  readonly stage: WebProfileBootErrorStage;
  readonly targetUrl: string | null;

  constructor(
    code: WebProfileBootErrorCode,
    stage: WebProfileBootErrorStage,
    message: string,
    targetUrl: string | null = null,
  ) {
    super(message);
    this.name = 'WebProfileBootError';
    this.code = code;
    this.stage = stage;
    this.targetUrl = targetUrl;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isInventorySummary(value: unknown): value is OfficialWebInventorySummary {
  if (!isRecord(value)) return false;
  if (!Array.isArray(value['layers'])) return false;
  if (typeof value['totalEffectiveRows'] !== 'number') return false;
  if (typeof value['sessionQuerySqliteTag'] !== 'string') return false;
  const counts = value['counts'];
  if (!isRecord(counts)) return false;
  return (
    typeof counts['active'] === 'number' &&
    typeof counts['deferred'] === 'number' &&
    typeof counts['disabled'] === 'number' &&
    typeof counts['offlineExcluded'] === 'number'
  );
}

function isConfigPayload(value: unknown): value is WebProfileConfigPayload {
  if (!isRecord(value)) return false;
  return isInventorySummary(value['inventory']);
}

function wrapInventoryAsConfig(
  inventory: OfficialWebInventorySummary,
  raw?: Record<string, unknown>,
): WebProfileConfigPayload {
  const upstreamTag =
    raw !== undefined && typeof raw['upstreamTag'] === 'string'
      ? raw['upstreamTag']
      : 'dsh-v0.2.2-rc.4';
  const upstreamCommit =
    raw !== undefined && typeof raw['upstreamCommit'] === 'string'
      ? raw['upstreamCommit']
      : '3f321d32bfe382212a8ed8785c1d47a5a300aa23';
  const hostEndpoint =
    raw !== undefined && typeof raw['hostEndpoint'] === 'string'
      ? raw['hostEndpoint']
      : DEFAULT_WEB_PROFILE_HOST_ENDPOINT;
  return {
    schemaVersion: 1,
    adapterId: ADAPTER_PACKAGE_ID,
    adapterBoundary: ADAPTER_BOUNDARY,
    officialCompatibilityClaim: false,
    upstreamTag,
    upstreamCommit,
    hostEndpoint,
    inventory,
  };
}

function extractConfigFromModule(mod: WebProfileConfigModule): WebProfileConfigPayload | null {
  const candidates: unknown[] = [];
  if (typeof mod.getPublicInventorySummary === 'function') {
    candidates.push(mod.getPublicInventorySummary());
  }
  if (mod.PUBLIC_INVENTORY_SUMMARY !== undefined) {
    candidates.push(mod.PUBLIC_INVENTORY_SUMMARY);
  }
  if (typeof mod.getWebProfileConfig === 'function') {
    candidates.push(mod.getWebProfileConfig());
  }
  if (mod.WEB_PROFILE_CONFIG !== undefined) {
    candidates.push(mod.WEB_PROFILE_CONFIG);
  }
  if (mod.default !== undefined) {
    candidates.push(typeof mod.default === 'function' ? mod.default() : mod.default);
  }

  for (const candidate of candidates) {
    if (isConfigPayload(candidate)) {
      return candidate;
    }
    if (isInventorySummary(candidate)) {
      return wrapInventoryAsConfig(
        candidate,
        isRecord(candidate) ? (candidate as Record<string, unknown>) : undefined,
      );
    }
  }
  return null;
}

function captureServerTimingIdentity(): WebProfileServerTimingIdentity {
  if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') {
    return {};
  }
  const navEntries = performance.getEntriesByType('navigation');
  const navigation = navEntries[0] as
    | (PerformanceNavigationTiming & { serverTiming?: PerformanceServerTiming[] })
    | undefined;
  const entries = navigation?.serverTiming;
  if (!Array.isArray(entries)) {
    return {};
  }
  const identity: WebProfileServerTimingIdentity = {};
  for (const entry of entries) {
    const desc = typeof entry.description === 'string' ? entry.description : '';
    if (desc.length === 0) continue;
    if (entry.name === PAGE_RELEASE_ENTRY) {
      identity.releaseId = desc;
    } else if (entry.name === HOST_INTERFACE_ENTRY) {
      identity.hostInterfaceVersion = desc;
    }
  }
  return identity;
}

function withRetryParam(url: string, attempt: number): string {
  if (attempt <= 0) {
    return url;
  }
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}retry=${attempt}`;
}

function readViewManifest(): WebProfileViewManifest {
  const el = document.getElementById(WEB_PROFILE_VIEWS_SCRIPT_ID);
  if (el === null || el.textContent === null || el.textContent.trim().length === 0) {
    throw new WebProfileBootError(
      'MISSING_VIEWS_MANIFEST',
      'manifest',
      `Missing #${WEB_PROFILE_VIEWS_SCRIPT_ID} views manifest script (declare app.views in app.json when selecting official-web-profile-adapter#client).`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(el.textContent);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new WebProfileBootError(
      'MALFORMED_VIEWS_MANIFEST',
      'manifest',
      `Malformed #${WEB_PROFILE_VIEWS_SCRIPT_ID} JSON manifest: ${detail}`,
    );
  }

  if (!isRecord(parsed) || !Array.isArray(parsed['items'])) {
    throw new WebProfileBootError(
      'MALFORMED_VIEWS_MANIFEST',
      'manifest',
      `Malformed #${WEB_PROFILE_VIEWS_SCRIPT_ID} manifest: expected object with items array.`,
    );
  }

  const items: WebProfileViewManifestItem[] = [];
  for (const rawItem of parsed['items']) {
    if (
      isRecord(rawItem) &&
      typeof rawItem['id'] === 'string' &&
      rawItem['id'].length > 0 &&
      typeof rawItem['label'] === 'string' &&
      typeof rawItem['url'] === 'string' &&
      rawItem['url'].length > 0
    ) {
      items.push({
        id: rawItem['id'],
        label: rawItem['label'],
        url: rawItem['url'],
      });
    }
  }

  const defaultId =
    typeof parsed['default'] === 'string' && parsed['default'].length > 0
      ? parsed['default']
      : WEB_PROFILE_DEFAULT_VIEW_ALIASES[0];

  return { default: defaultId, items };
}

function isConfigViewId(id: string): boolean {
  return (WEB_PROFILE_CONFIG_VIEW_ALIASES as readonly string[]).includes(id);
}

function resolveManifestSelection(manifest: WebProfileViewManifest): {
  viewItem: WebProfileViewManifestItem;
  configItem: WebProfileViewManifestItem | null;
  deferredUrls: Record<string, string>;
} {
  let configItem: WebProfileViewManifestItem | null = null;
  for (const alias of WEB_PROFILE_CONFIG_VIEW_ALIASES) {
    const match = manifest.items.find((item) => item.id === alias);
    if (match !== undefined) {
      configItem = match;
      break;
    }
  }

  const byDefault = manifest.items.find(
    (item) => item.id === manifest.default && item !== configItem,
  );
  let viewItem: WebProfileViewManifestItem | undefined = byDefault;
  if (viewItem === undefined) {
    for (const alias of WEB_PROFILE_DEFAULT_VIEW_ALIASES) {
      const match = manifest.items.find((item) => item.id === alias && item !== configItem);
      if (match !== undefined) {
        viewItem = match;
        break;
      }
    }
  }
  if (viewItem === undefined) {
    viewItem = manifest.items.find((item) => item !== configItem && !isConfigViewId(item.id));
  }

  if (viewItem === undefined) {
    throw new WebProfileBootError(
      'MISSING_VIEW_ENTRY',
      'manifest',
      `No mountable view entry found in #${WEB_PROFILE_VIEWS_SCRIPT_ID} (default="${manifest.default}", items=${manifest.items.length}).`,
    );
  }

  const deferredUrls: Record<string, string> = {};
  for (const item of manifest.items) {
    if (item !== viewItem) {
      deferredUrls[item.id] = item.url;
    }
  }

  return { viewItem, configItem, deferredUrls };
}

function scheduleDeferredMount(task: () => void): void {
  const runOnIdle = (): void => {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(task, { timeout: 150 });
    } else {
      window.setTimeout(task, 0);
    }
  };
  if (typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(runOnIdle);
  } else {
    runOnIdle();
  }
}

function setStatus(text: string): void {
  const statusEl = document.getElementById(STATUS_ID);
  if (statusEl !== null) {
    statusEl.textContent = text;
  }
}

function clearErrorDisplay(): void {
  const errorEl = document.getElementById(ERROR_ID);
  if (errorEl !== null) {
    errorEl.hidden = true;
    errorEl.textContent = '';
    delete errorEl.dataset.errorCode;
    delete errorEl.dataset.errorStage;
    delete errorEl.dataset.errorAttempt;
  }
  delete document.documentElement.dataset.bootErrorCode;
  delete document.documentElement.dataset.bootErrorStage;
}

function clearRetrySlot(): void {
  const slot = document.getElementById(RETRY_SLOT_ID);
  if (slot !== null) {
    slot.replaceChildren();
  }
}

function renderRetryButton(onRetry: () => void): void {
  const slot = document.getElementById(RETRY_SLOT_ID);
  if (slot === null) {
    return;
  }
  slot.replaceChildren();
  const btn = document.createElement('button');
  btn.id = RETRY_BTN_ID;
  btn.dataset.testid = 'shell-retry';
  btn.type = 'button';
  btn.textContent = 'Retry loading interactive view';
  btn.addEventListener(
    'click',
    () => {
      btn.disabled = true;
      onRetry();
    },
    { once: true },
  );
  slot.appendChild(btn);
}

export interface BootOfficialWebProfileClientOptions {
  mountId?: string;
  hostEndpoint?: string;
  immediate?: boolean;
}

export function createOfficialWebProfileClientController(
  options?: BootOfficialWebProfileClientOptions,
): {
  diagnostics: WebProfileBootDiagnostics;
  start: () => Promise<MountedWebProfileViewHandle | null>;
} {
  let phase: WebProfileBootPhase = 'pending';
  let attempt = 0;
  let inFlight = false;
  let currentHandle: MountedWebProfileViewHandle | null = null;
  let selectedView: WebProfileViewManifestItem | null = null;
  let selectedConfig: WebProfileViewManifestItem | null = null;
  let lastError: WebProfileBootErrorRecord | null = null;
  const history: WebProfileBootErrorRecord[] = [];
  const identity = captureServerTimingIdentity();

  const invokeHost = async (
    servicePath: string,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<Response> => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (identity.releaseId !== undefined) {
      headers[PAGE_RELEASE_HEADER] = identity.releaseId;
    }
    if (identity.hostInterfaceVersion !== undefined) {
      headers[HOST_INTERFACE_HEADER] = identity.hostInterfaceVersion;
    }
    return fetch(servicePath, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      ...(signal !== undefined ? { signal } : {}),
    });
  };

  const syncDiagnostics = (): void => {
    diagnostics.phase = phase;
    diagnostics.attempt = attempt;
    diagnostics.selectedView = selectedView;
    diagnostics.selectedConfig = selectedConfig;
    diagnostics.lastError = lastError;
    window.__AIAPP_WEB_PROFILE_DIAGNOSTICS__ = diagnostics;
  };

  const recordFailure = (err: WebProfileBootError): void => {
    phase = 'view-error';
    const record: WebProfileBootErrorRecord = {
      code: err.code,
      stage: err.stage,
      message: err.message,
      attempt,
      targetUrl: err.targetUrl,
      timestamp: new Date().toISOString(),
    };
    lastError = record;
    history.push(record);
    syncDiagnostics();

    document.documentElement.dataset.viewPhase = 'view-error';
    document.documentElement.dataset.bootAttempt = String(attempt);
    document.documentElement.dataset.bootErrorCode = record.code;
    document.documentElement.dataset.bootErrorStage = record.stage;

    setStatus(
      `Interactive view failed to load (${record.code}). Use Retry below or reload this page.`,
    );
    const errorEl = document.getElementById(ERROR_ID);
    if (errorEl !== null) {
      errorEl.textContent = `[${record.code}] ${record.message} Use Retry or reload this page.`;
      errorEl.dataset.errorCode = record.code;
      errorEl.dataset.errorStage = record.stage;
      errorEl.dataset.errorAttempt = String(record.attempt);
      errorEl.hidden = false;
    }

    if (RETRYABLE_ERROR_CODES.has(record.code)) {
      renderRetryButton(() => {
        void runAttempt(attempt + 1);
      });
    } else {
      clearRetrySlot();
    }

    window.dispatchEvent(
      new CustomEvent<WebProfileBootErrorRecord>(WEB_PROFILE_ERROR_EVENT, {
        detail: record,
      }),
    );
  };

  const runAttempt = async (nextAttempt: number): Promise<MountedWebProfileViewHandle | null> => {
    if (inFlight) {
      return currentHandle;
    }
    inFlight = true;
    attempt = nextAttempt;
    phase = 'loading';
    document.documentElement.dataset.adapterBoundary = ADAPTER_BOUNDARY;
    document.documentElement.dataset.viewPhase = 'loading';
    document.documentElement.dataset.bootAttempt = String(attempt);
    clearErrorDisplay();
    clearRetrySlot();
    setStatus(
      attempt === 0
        ? 'Static shell ready. Loading deferred Web profile view...'
        : `Retrying Web profile view load (attempt ${attempt + 1})...`,
    );
    syncDiagnostics();

    try {
      const mountEl = document.getElementById(options?.mountId ?? MOUNT_ID);
      if (mountEl === null) {
        throw new WebProfileBootError(
          'MISSING_MOUNT_ELEMENT',
          'preflight',
          `Mount element #${options?.mountId ?? MOUNT_ID} was not found in the document.`,
        );
      }

      const manifest = readViewManifest();
      const selection = resolveManifestSelection(manifest);
      selectedView = selection.viewItem;
      selectedConfig = selection.configItem;
      syncDiagnostics();

      let loadedConfig: WebProfileConfigPayload | undefined =
        window.__AIAPP_WEB_PROFILE_CONFIG__;
      if (loadedConfig === undefined && window.__OFFICIAL_WEB_INVENTORY__ !== undefined) {
        loadedConfig = wrapInventoryAsConfig(window.__OFFICIAL_WEB_INVENTORY__);
      }

      if (selection.configItem !== null) {
        const configUrl = withRetryParam(selection.configItem.url, attempt);
        let configMod: WebProfileConfigModule;
        try {
          configMod = (await import(/* @vite-ignore */ configUrl)) as WebProfileConfigModule;
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          throw new WebProfileBootError(
            'CONFIG_LOAD_FAILED',
            'config-load',
            `Failed to import configuration module "${selection.configItem.id}" (${configUrl}): ${detail}`,
            configUrl,
          );
        }
        const extracted = extractConfigFromModule(configMod);
        if (extracted === null) {
          throw new WebProfileBootError(
            'CONFIG_LOAD_FAILED',
            'config-load',
            `Configuration module "${selection.configItem.id}" did not export a valid inventory summary or config payload.`,
            configUrl,
          );
        }
        loadedConfig = extracted;
      }

      const viewUrl = withRetryParam(selection.viewItem.url, attempt);
      let viewMod: WebProfileViewModule;
      try {
        viewMod = (await import(/* @vite-ignore */ viewUrl)) as WebProfileViewModule;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new WebProfileBootError(
          'VIEW_LOAD_FAILED',
          'view-load',
          `Failed to import view module "${selection.viewItem.id}" (${viewUrl}): ${detail}`,
          viewUrl,
        );
      }

      const mountFn =
        viewMod.mountWebProfileView ??
        viewMod.mountOfficialWebProfileView ??
        viewMod.mount ??
        (typeof viewMod.default === 'function' ? viewMod.default : undefined);

      if (typeof mountFn !== 'function') {
        throw new WebProfileBootError(
          'VIEW_EXPORT_MISSING',
          'view-load',
          `View module "${selection.viewItem.id}" does not export mountWebProfileView, mountOfficialWebProfileView, mount, or default function.`,
          viewUrl,
        );
      }

      const hostEndpoint =
        options?.hostEndpoint ?? loadedConfig?.hostEndpoint ?? DEFAULT_WEB_PROFILE_HOST_ENDPOINT;
      const context: WebProfileClientMountContext = {
        staticShellEl: document.getElementById(STATIC_SHELL_ID),
        mountEl,
        viewItem: selection.viewItem,
        ...(loadedConfig !== undefined ? { config: loadedConfig } : {}),
        ...(loadedConfig !== undefined ? { inventory: loadedConfig.inventory } : {}),
        deferredUrls: selection.deferredUrls,
        identity,
        hostEndpoint,
        invokeHost,
        adapterBoundary: ADAPTER_BOUNDARY,
      };

      if (currentHandle !== null) {
        try {
          currentHandle.unmount();
        } catch {
          // Best-effort cleanup before remount.
        }
        currentHandle = null;
      }

      let handle: MountedWebProfileViewHandle;
      try {
        handle = await mountFn(mountEl, context);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new WebProfileBootError(
          'VIEW_MOUNT_FAILED',
          'view-mount',
          `View module "${selection.viewItem.id}" failed while mounting: ${detail}`,
          viewUrl,
        );
      }

      currentHandle = handle;
      phase = 'view-ready';
      lastError = null;
      syncDiagnostics();

      document.documentElement.dataset.viewPhase = 'view-ready';
      clearErrorDisplay();
      clearRetrySlot();
      setStatus('Interactive Web profile view ready (0 idle host dispatches).');
      window.__OFFICIAL_WEB_VIEW_HANDLE__ = handle;

      window.dispatchEvent(
        new CustomEvent(WEB_PROFILE_READY_EVENT, {
          detail: {
            viewId: selection.viewItem.id,
            configId: selection.configItem?.id ?? null,
            attempt,
            adapterBoundary: ADAPTER_BOUNDARY,
          },
        }),
      );

      return handle;
    } catch (err) {
      const bootErr =
        err instanceof WebProfileBootError
          ? err
          : new WebProfileBootError(
              'VIEW_MOUNT_FAILED',
              'view-mount',
              err instanceof Error ? err.message : String(err),
            );
      recordFailure(bootErr);
      return null;
    } finally {
      inFlight = false;
    }
  };

  const diagnostics: WebProfileBootDiagnostics = {
    adapterId: ADAPTER_PACKAGE_ID,
    adapterBoundary: ADAPTER_BOUNDARY,
    officialCompatibilityClaim: false,
    phase,
    attempt,
    selectedView,
    selectedConfig,
    loadedFromDemoEndpoints: false,
    lastError,
    history,
    retry: () => runAttempt(attempt + 1),
  };

  syncDiagnostics();

  return {
    diagnostics,
    start: () => runAttempt(0),
  };
}

export function bootOfficialWebProfileView(
  options?: BootOfficialWebProfileClientOptions,
): Promise<MountedWebProfileViewHandle | null> {
  const controller = createOfficialWebProfileClientController(options);
  if (options?.immediate === true) {
    return controller.start();
  }
  return new Promise<MountedWebProfileViewHandle | null>((resolve) => {
    scheduleDeferredMount(() => {
      void controller.start().then(resolve);
    });
  });
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const boot = (): void => {
    void bootOfficialWebProfileView();
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
}
