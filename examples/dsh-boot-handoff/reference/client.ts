// Framework-free bootstrapper for the official DSH [data-dsh-boot] + BootHandoff reference leg.
// Must NOT import 'react' or 'react-dom' directly.

const VIEWS_SCRIPT_ID = 'aiapp-views';
const PAGE_RELEASE_ENTRY = 'aiapppage';
const HOST_INTERFACE_ENTRY = 'aiapphost';
const PAGE_RELEASE_HEADER = 'x-aiapp-page-release';
const HOST_INTERFACE_HEADER = 'x-aiapp-host-interface';
const RELOAD_HINT = 'A newer version is available — reload this page to continue.';

interface ViewManifestItem {
  id: string;
  label: string;
  url: string;
}

interface ViewManifest {
  default: string;
  items: ViewManifestItem[];
}

export interface ServerTimingIdentity {
  releaseId?: string;
  hostInterfaceVersion?: string;
}

export interface HostAnalyzeResult {
  ok: boolean;
  status: number;
  text: string;
  data?: unknown;
}

export interface DeferredViewUrls {
  'auto-outline'?: string;
  'auto-shortcuts'?: string;
  'ondemand-inspector'?: string;
  [key: string]: string | undefined;
}

export interface MountDshReferenceOptions {
  rootEl: HTMLElement;
  deferredUrls: DeferredViewUrls;
  callHostAnalyzeDraft: (draft: string) => Promise<HostAnalyzeResult>;
  serverTiming: ServerTimingIdentity | null;
}

interface DshBootModule {
  mountDshReference: (opts: MountDshReferenceOptions) => Promise<(() => void) | void> | (() => void) | void;
}

let capturedTiming: ServerTimingIdentity | null = null;
let timingCaptured = false;

function captureServerTimingIdentity(): ServerTimingIdentity | null {
  if (timingCaptured) {
    return capturedTiming;
  }
  timingCaptured = true;
  const nav = performance.getEntriesByType('navigation')[0] as
    | (PerformanceNavigationTiming & { serverTiming?: PerformanceServerTiming[] })
    | undefined;
  const entries = nav?.serverTiming;
  if (!Array.isArray(entries)) {
    return null;
  }
  const identity: ServerTimingIdentity = {};
  for (const entry of entries) {
    const desc = typeof entry.description === 'string' ? entry.description : '';
    if (desc.length === 0) continue;
    if (entry.name === PAGE_RELEASE_ENTRY) {
      identity.releaseId = desc;
    } else if (entry.name === HOST_INTERFACE_ENTRY) {
      identity.hostInterfaceVersion = desc;
    }
  }
  if (identity.releaseId !== undefined || identity.hostInterfaceVersion !== undefined) {
    capturedTiming = identity;
  }
  return capturedTiming;
}

function readViewManifest(): ViewManifest | null {
  const el = document.getElementById(VIEWS_SCRIPT_ID);
  if (el === null || typeof el.textContent !== 'string') {
    return null;
  }
  try {
    const parsed = JSON.parse(el.textContent) as Partial<ViewManifest>;
    if (typeof parsed.default !== 'string' || !Array.isArray(parsed.items)) {
      return null;
    }
    const items = parsed.items.filter(
      (item): item is ViewManifestItem =>
        typeof item === 'object' &&
        item !== null &&
        typeof item.id === 'string' &&
        typeof item.label === 'string' &&
        typeof item.url === 'string',
    );
    return { default: parsed.default, items };
  } catch {
    return null;
  }
}

function buildRetryUrl(baseUrl: string, attempt: number): string {
  if (attempt <= 0) return baseUrl;
  const sep = baseUrl.includes('?') ? '&' : '?';
  return `${baseUrl}${sep}retry=${attempt}`;
}

async function callHostAnalyzeDraft(draft: string): Promise<HostAnalyzeResult> {
  const identity = captureServerTimingIdentity();
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (identity?.releaseId !== undefined) {
    headers[PAGE_RELEASE_HEADER] = identity.releaseId;
  }
  if (identity?.hostInterfaceVersion !== undefined) {
    headers[HOST_INTERFACE_HEADER] = identity.hostInterfaceVersion;
  }
  try {
    const res = await fetch('/host/analyzeDraft', {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: draft }),
    });
    if (res.status === 409) {
      return { ok: false, status: 409, text: RELOAD_HINT };
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        text: `Host request failed with HTTP ${res.status}.`,
      };
    }
    const data = (await res.json()) as unknown;
    return {
      ok: true,
      status: res.status,
      text: JSON.stringify(data, null, 2),
      data,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: 0,
      text: `Host request failed: ${detail}`,
    };
  }
}

function renderBootFailure(
  rootEl: HTMLElement,
  message: string,
  onRetry: () => void,
): void {
  document.documentElement.dataset.aiappBootPhase = 'load-failed';
  const statusEl = rootEl.querySelector<HTMLElement>('#boot-status');
  if (statusEl !== null) {
    statusEl.textContent = `Failed to load DSH reference view: ${message}`;
  }
  const bootInner =
    rootEl.querySelector<HTMLElement>('[data-dsh-boot] > div') ??
    rootEl.querySelector<HTMLElement>('[data-dsh-boot]') ??
    rootEl;
  let retryBtn = rootEl.querySelector<HTMLButtonElement>('#boot-retry-btn');
  if (retryBtn === null) {
    retryBtn = document.createElement('button');
    retryBtn.id = 'boot-retry-btn';
    retryBtn.type = 'button';
    retryBtn.textContent = 'Retry DSH boot';
    retryBtn.addEventListener('click', () => {
      onRetry();
    });
    bootInner.appendChild(retryBtn);
  }
  retryBtn.disabled = false;
  window.dispatchEvent(
    new CustomEvent('aiapp:boot-failed', {
      detail: { leg: 'reference', message },
    }),
  );
}

async function boot(attempt = 0): Promise<void> {
  const rootEl = document.getElementById('dsh-root');
  if (rootEl === null) {
    return;
  }

  document.documentElement.dataset.aiappBootPhase = 'loading';
  const serverTiming = captureServerTimingIdentity();
  const manifest = readViewManifest();
  if (manifest === null) {
    renderBootFailure(rootEl, 'Missing or invalid #aiapp-views manifest.', () => {
      void boot(attempt + 1);
    });
    return;
  }

  const urlMap: Record<string, string> = {};
  for (const item of manifest.items) {
    urlMap[item.id] = item.url;
  }

  const dshBootUrl = urlMap['dsh-boot'];
  if (typeof dshBootUrl !== 'string' || dshBootUrl.length === 0) {
    renderBootFailure(rootEl, 'View "dsh-boot" not found in #aiapp-views.', () => {
      void boot(attempt + 1);
    });
    return;
  }

  const deferredUrls: DeferredViewUrls = {
    'auto-outline': urlMap['auto-outline'],
    'auto-shortcuts': urlMap['auto-shortcuts'],
    'ondemand-inspector': urlMap['ondemand-inspector'],
  };

  try {
    const mod = (await import(buildRetryUrl(dshBootUrl, attempt))) as Partial<DshBootModule>;
    if (typeof mod.mountDshReference !== 'function') {
      throw new Error('dsh-boot module does not export mountDshReference');
    }
    await mod.mountDshReference({
      rootEl,
      deferredUrls,
      callHostAnalyzeDraft,
      serverTiming,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    renderBootFailure(rootEl, message, () => {
      void boot(attempt + 1);
    });
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    void boot(0);
  });
} else {
  void boot(0);
}
