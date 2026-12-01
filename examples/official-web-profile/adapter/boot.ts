import {
  mountOfficialWebProfileView,
  type MountedWebProfileViewHandle,
  type OfficialWebInventorySummary,
} from './view.js';

declare global {
  interface Window {
    __OFFICIAL_WEB_INVENTORY__?: OfficialWebInventorySummary;
    __OFFICIAL_WEB_VIEW_HANDLE__?: MountedWebProfileViewHandle;
  }
}

const MOUNT_ID = 'view-mount';
const STATUS_ID = 'shell-status';
const ERROR_ID = 'shell-error';

async function loadInventorySummary(inventoryUrl: string): Promise<OfficialWebInventorySummary> {
  if (window.__OFFICIAL_WEB_INVENTORY__ !== undefined) {
    return window.__OFFICIAL_WEB_INVENTORY__;
  }
  const res = await fetch(inventoryUrl, {
    headers: { accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch inventory (${res.status})`);
  }
  return (await res.json()) as OfficialWebInventorySummary;
}

export async function bootOfficialWebProfileView(options?: {
  mountId?: string;
  inventoryUrl?: string;
  hostEndpoint?: string;
}): Promise<MountedWebProfileViewHandle | null> {
  const mountEl = document.getElementById(options?.mountId ?? MOUNT_ID);
  if (mountEl === null) {
    return null;
  }

  const statusEl = document.getElementById(STATUS_ID);
  const errorEl = document.getElementById(ERROR_ID);

  try {
    const inventory = await loadInventorySummary(options?.inventoryUrl ?? '/api/inventory');
    const handle = await mountOfficialWebProfileView(mountEl, {
      inventory,
      ...(options?.hostEndpoint !== undefined ? { hostEndpoint: options.hostEndpoint } : {}),
    });

    document.documentElement.dataset.viewPhase = 'view-ready';
    if (statusEl !== null) {
      statusEl.textContent = 'Interactive Web profile view ready (0 idle host dispatches).';
    }
    if (errorEl !== null) {
      errorEl.hidden = true;
    }

    window.__OFFICIAL_WEB_VIEW_HANDLE__ = handle;
    return handle;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    document.documentElement.dataset.viewPhase = 'view-error';
    if (errorEl !== null) {
      errorEl.textContent = `Web profile view failed to mount: ${message}`;
      errorEl.hidden = false;
    }
    throw err;
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  void bootOfficialWebProfileView();
}
