/**
 * Browser client export (`parity-slice-shell#client`) for `examples/official-web-parity-slice`.
 *
 * Responsibilities:
 * - Zero external npm dependencies (cleanly bundled by `scripts/build.ts`).
 * - Reads `#aiapp-views` JSON manifest (`parity-slice-main` and `parity-slice-on-demand`).
 * - Performs same-page handoff after first paint (no navigation/reload, no full-screen
 *   splash, zero `/host/*` Worker dispatches).
 * - Dynamically imports ONLY `parity-slice-main` on boot (never `parity-slice-on-demand`).
 * - Passes `loadOnDemandPanel` into `mount({ root, loadOnDemandPanel })` so clicking
 *   `[data-on-demand-trigger]` dynamically imports `parity-slice-on-demand` and mounts it
 *   into `#on-demand-mount`.
 * - Sets `document.documentElement.dataset.handoffPhase = 'ready'` after mount completes,
 *   with retryable error UI on failure.
 */

export const PARITY_VIEWS_SCRIPT_ID = 'aiapp-views' as const;
export const PARITY_MAIN_VIEW_ID = 'parity-slice-main' as const;
export const PARITY_ON_DEMAND_VIEW_ID = 'parity-slice-on-demand' as const;

const MOUNT_ID = 'view-mount';
const ON_DEMAND_MOUNT_ID = 'on-demand-mount';
const STATUS_ID = 'shell-status';
const ERROR_ID = 'shell-error';
const RETRY_SLOT_ID = 'shell-retry-slot';
const RETRY_BTN_ID = 'shell-retry-btn';

export interface ParityViewManifestItem {
  id: string;
  label: string;
  url: string;
}

export interface ParityViewManifest {
  default: string;
  items: ParityViewManifestItem[];
}

export interface MountedParityHandle {
  unmount?: () => void | Promise<void>;
}

export interface ParityMainMountContext {
  root: HTMLElement;
  loadOnDemandPanel: () => Promise<MountedParityHandle | void>;
}

export interface ParityMainModule {
  mount?: (ctx: ParityMainMountContext) => Promise<MountedParityHandle | void> | MountedParityHandle | void;
  default?: (ctx: ParityMainMountContext) => Promise<MountedParityHandle | void> | MountedParityHandle | void;
}

export interface ParityOnDemandModule {
  mount?: (ctx: { root: HTMLElement }) => Promise<MountedParityHandle | void> | MountedParityHandle | void;
  mountOnDemandPanel?: (ctx: { root: HTMLElement }) => Promise<MountedParityHandle | void> | MountedParityHandle | void;
  default?: (ctx: { root: HTMLElement }) => Promise<MountedParityHandle | void> | MountedParityHandle | void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readViewManifest(): ParityViewManifest {
  const el = document.getElementById(PARITY_VIEWS_SCRIPT_ID);
  if (el === null || el.textContent === null || el.textContent.trim().length === 0) {
    throw new Error(`Missing #${PARITY_VIEWS_SCRIPT_ID} views manifest script.`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(el.textContent);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Malformed #${PARITY_VIEWS_SCRIPT_ID} JSON manifest: ${detail}`);
  }

  if (!isRecord(parsed) || !Array.isArray(parsed['items'])) {
    throw new Error(`Malformed #${PARITY_VIEWS_SCRIPT_ID} manifest: expected items array.`);
  }

  const items: ParityViewManifestItem[] = [];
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
      : PARITY_MAIN_VIEW_ID;

  return { default: defaultId, items };
}

function withRetryParam(url: string, attempt: number): string {
  if (attempt <= 0) {
    return url;
  }
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}retry=${attempt}`;
}

function scheduleAfterFirstPaint(task: () => void): void {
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
  }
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
  btn.textContent = 'Retry loading official shortcuts plugin';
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

export function bootParitySliceClient(): Promise<void> {
  let attempt = 0;
  let inFlight = false;
  let currentHandle: MountedParityHandle | null = null;
  let onDemandPromise: Promise<MountedParityHandle | void> | null = null;

  const runAttempt = async (nextAttempt: number): Promise<void> => {
    if (inFlight) {
      return;
    }
    inFlight = true;
    attempt = nextAttempt;
    document.documentElement.dataset.handoffPhase = 'loading';
    clearErrorDisplay();
    clearRetrySlot();
    setStatus(
      attempt === 0
        ? 'Static shell ready. Performing same-page handoff to official shortcuts plugin...'
        : `Retrying same-page handoff (attempt ${attempt + 1})...`,
    );

    try {
      const rootEl = document.getElementById(MOUNT_ID);
      if (rootEl === null) {
        throw new Error(`Mount element #${MOUNT_ID} was not found.`);
      }

      const manifest = readViewManifest();
      const mainItem =
        manifest.items.find((item) => item.id === PARITY_MAIN_VIEW_ID) ??
        manifest.items.find((item) => item.id === manifest.default);
      if (mainItem === undefined) {
        throw new Error(`Missing "${PARITY_MAIN_VIEW_ID}" entry in #${PARITY_VIEWS_SCRIPT_ID}.`);
      }

      const onDemandItem = manifest.items.find((item) => item.id === PARITY_ON_DEMAND_VIEW_ID);

      const loadOnDemandPanel = async (): Promise<MountedParityHandle | void> => {
        if (onDemandPromise !== null) {
          return onDemandPromise;
        }
        if (onDemandItem === undefined) {
          throw new Error(
            `Missing "${PARITY_ON_DEMAND_VIEW_ID}" entry in #${PARITY_VIEWS_SCRIPT_ID}.`,
          );
        }
        onDemandPromise = (async () => {
          const targetEl =
            rootEl.querySelector<HTMLElement>(`#${ON_DEMAND_MOUNT_ID}`) ??
            document.getElementById(ON_DEMAND_MOUNT_ID);
          if (targetEl === null) {
            throw new Error(`On-demand mount element #${ON_DEMAND_MOUNT_ID} was not found.`);
          }
          const mod = (await import(
            /* @vite-ignore */ onDemandItem.url
          )) as ParityOnDemandModule;
          const mountOnDemand =
            mod.mount ??
            mod.mountOnDemandPanel ??
            (typeof mod.default === 'function' ? mod.default : undefined);
          if (typeof mountOnDemand !== 'function') {
            throw new Error(
              `On-demand module "${onDemandItem.id}" does not export mount/mountOnDemandPanel/default.`,
            );
          }
          return await mountOnDemand({ root: targetEl });
        })().catch((err) => {
          onDemandPromise = null;
          throw err;
        });
        return onDemandPromise;
      };

      const mainUrl = withRetryParam(mainItem.url, attempt);
      const mainMod = (await import(/* @vite-ignore */ mainUrl)) as ParityMainModule;
      const mountFn =
        mainMod.mount ??
        (typeof mainMod.default === 'function' ? mainMod.default : undefined);
      if (typeof mountFn !== 'function') {
        throw new Error(
          `Main view module "${mainItem.id}" does not export mount or default function.`,
        );
      }

      if (currentHandle?.unmount !== undefined) {
        try {
          await currentHandle.unmount();
        } catch {
          // Best-effort cleanup before remount.
        }
        currentHandle = null;
      }

      const handle = await mountFn({
        root: rootEl,
        loadOnDemandPanel,
      });
      if (handle !== undefined && handle !== null) {
        currentHandle = handle;
      }

      document.documentElement.dataset.handoffPhase = 'ready';
      clearErrorDisplay();
      clearRetrySlot();
      setStatus(
        'Same-page handoff complete. Official @deepseek-ai/dsh-client-ui-shortcuts@0.2.2-rc.4 mounted (0 host dispatches).',
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      document.documentElement.dataset.handoffPhase = 'error';
      setStatus('Interactive shortcuts plugin failed to load. Use Retry below or reload.');
      const errorEl = document.getElementById(ERROR_ID);
      if (errorEl !== null) {
        errorEl.textContent = message;
        errorEl.hidden = false;
      }
      renderRetryButton(() => {
        void runAttempt(attempt + 1);
      });
    } finally {
      inFlight = false;
    }
  };

  return new Promise<void>((resolve) => {
    scheduleAfterFirstPaint(() => {
      void runAttempt(0).then(resolve);
    });
  });
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const start = (): void => {
    void bootParitySliceClient();
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
}
