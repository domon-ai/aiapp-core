/**
 * Standalone diagnostic harness entry (ONLY bundled by `adapter/dev.ts` as `/view.js`).
 *
 * This file is intentionally NOT declared in `plugin.json` exports. Standard
 * `aiapp-core` consumer apps MUST load views/config through the declared
 * `client` export (`./boot.ts`) and `#aiapp-views` manifest instead of `/view.js`
 * or the standalone demo `/api/inventory` endpoint.
 */
import {
  mountOfficialWebProfileView,
  type MountedWebProfileViewHandle,
  type OfficialWebInventorySummary,
} from './view.js';

const MOUNT_ID = 'view-mount';
const STATUS_ID = 'shell-status';
const ERROR_ID = 'shell-error';
const RETRY_SLOT_ID = 'shell-retry-slot';
const RETRY_BTN_ID = 'shell-retry-btn';

function withRetryParam(url: string, attempt: number): string {
  if (attempt <= 0) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}retry=${attempt}`;
}

async function loadStandaloneInventory(
  inventoryUrl: string,
  attempt: number,
): Promise<OfficialWebInventorySummary> {
  if (window.__OFFICIAL_WEB_INVENTORY__ !== undefined) {
    return window.__OFFICIAL_WEB_INVENTORY__;
  }
  const res = await fetch(withRetryParam(inventoryUrl, attempt), {
    headers: { accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch standalone demo inventory (${res.status})`);
  }
  return (await res.json()) as OfficialWebInventorySummary;
}

function clearStandaloneRetry(): void {
  const slot = document.getElementById(RETRY_SLOT_ID);
  if (slot !== null) {
    slot.replaceChildren();
  }
}

function renderStandaloneRetry(onRetry: () => void): void {
  const slot = document.getElementById(RETRY_SLOT_ID);
  if (slot === null) return;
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

export async function bootStandaloneHarnessView(options?: {
  mountId?: string;
  inventoryUrl?: string;
  hostEndpoint?: string;
  attempt?: number;
}): Promise<MountedWebProfileViewHandle | null> {
  const mountEl = document.getElementById(options?.mountId ?? MOUNT_ID);
  if (mountEl === null) {
    return null;
  }

  const attempt = options?.attempt ?? 0;
  const statusEl = document.getElementById(STATUS_ID);
  const errorEl = document.getElementById(ERROR_ID);

  document.documentElement.dataset.viewPhase = 'loading';
  document.documentElement.dataset.bootAttempt = String(attempt);
  clearStandaloneRetry();
  if (errorEl !== null) {
    errorEl.hidden = true;
    errorEl.textContent = '';
  }
  if (statusEl !== null) {
    statusEl.textContent =
      attempt === 0
        ? 'Static shell ready. Loading standalone Web profile view...'
        : `Retrying standalone Web profile view (attempt ${attempt + 1})...`;
  }

  try {
    const inventory = await loadStandaloneInventory(
      options?.inventoryUrl ?? '/api/inventory',
      attempt,
    );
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
    clearStandaloneRetry();

    window.__OFFICIAL_WEB_VIEW_HANDLE__ = handle;
    return handle;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    document.documentElement.dataset.viewPhase = 'view-error';
    if (statusEl !== null) {
      statusEl.textContent =
        'Failed to load standalone Web profile view. Use Retry below or reload this page.';
    }
    if (errorEl !== null) {
      errorEl.textContent = `Web profile view failed to mount: ${message}. Click Retry or reload this page.`;
      errorEl.hidden = false;
    }
    renderStandaloneRetry(() => {
      void bootStandaloneHarnessView({
        ...options,
        attempt: attempt + 1,
      });
    });
    return null;
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  void bootStandaloneHarnessView();
}
