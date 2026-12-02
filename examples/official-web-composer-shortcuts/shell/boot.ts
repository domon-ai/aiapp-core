/**
 * Browser client export (`composer-shortcuts-shell#client`) for
 * `examples/official-web-composer-shortcuts`.
 *
 * Responsibilities:
 * - Zero external npm dependencies (cleanly bundled by `scripts/build.ts`).
 * - Reads `#aiapp-views` JSON manifest (`{ default, items }`).
 * - Defers handoff after first paint and waits for `compositionend` if composing.
 * - Captures `initialDraft` (`text`, `selectionStart`, `selectionEnd`,
 *   `selectionDirection`, `wasFocused`) from `#shell-draft-input`.
 * - Tracks `composerPhase` (`static-shell | loading | ready | error`) separately
 *   from `handoffPhase` (`static-shell | loading | ready | degraded | error`).
 * - Hides `#static-shell` / `#shell-draft-input` immediately once `DraftEditor` mounts,
 *   without blocking on optional contributions or re-showing `#static-shell` on
 *   optional contribution failure.
 * - Manages per-contribution lifecycle (`loading | enabled | disabled | error`)
 *   with monotonic `epoch`, `AbortController`, cached `loadedModule`, and
 *   stale-load race guards, mounted into `#contribution-controls`.
 */

import {
  mountContributionControls,
  type ContributionController,
  type ContributionEntryState,
  type ContributionStatus,
} from './controls.ts';

export const VIEWS_SCRIPT_ID = 'aiapp-views' as const;
const STATIC_SHELL_ID = 'static-shell';
const DRAFT_INPUT_ID = 'shell-draft-input';
const STATUS_ID = 'shell-status';
const ERROR_ID = 'shell-error';
const RETRY_BTN_ID = 'shell-retry-btn';
const MOUNT_ID = 'composer-mount';
const CONTRIBUTION_CONTROLS_ID = 'contribution-controls';

export type ShellSelectionDirection = 'forward' | 'backward' | 'none';
export type ComposerPhase = 'static-shell' | 'loading' | 'ready' | 'error';
export type HandoffPhase = 'static-shell' | 'loading' | 'ready' | 'degraded' | 'error';

export interface ShellDraftHandoff {
  text: string;
  selectionStart: number;
  selectionEnd: number;
  selectionDirection: ShellSelectionDirection;
  wasFocused: boolean;
  capturedAtMs: number;
  waitedForCompositionEnd: boolean;
}

export interface ViewManifestItem {
  id: string;
  label: string;
  url: string;
}

export interface ViewManifest {
  default: string;
  items: ViewManifestItem[];
}

export interface MountedComposerHandle {
  ctx: unknown;
  localeService: unknown;
  sharedModules: Record<string, unknown>;
  unmount: () => void | Promise<void>;
  getDraftText: () => string;
  registerMountedContribution?: (id: string, handle?: unknown) => void;
}

interface ComposerViewModule {
  mountOfficialComposer?: (
    rootEl: HTMLElement,
    options?: { initialDraft?: ShellDraftHandoff },
  ) => Promise<MountedComposerHandle> | MountedComposerHandle;
  mount?: (
    rootEl: HTMLElement,
    options?: { initialDraft?: ShellDraftHandoff },
  ) => Promise<MountedComposerHandle> | MountedComposerHandle;
}

interface ContributionModule {
  mountContribution?: (args: {
    ctx: unknown;
    localeService: unknown;
    sharedModules: Record<string, unknown>;
    root: HTMLElement;
    signal?: AbortSignal;
  }) => Promise<unknown> | unknown;
  default?: (args: {
    ctx: unknown;
    localeService: unknown;
    sharedModules: Record<string, unknown>;
    root: HTMLElement;
    signal?: AbortSignal;
  }) => Promise<unknown> | unknown;
}

export interface ContributionSnapshotItem extends ContributionEntryState {
  epoch: number;
  desiredEnabled: boolean;
  attempt: number;
}

interface InternalContributionEntry {
  id: string;
  label: string;
  url: string;
  status: ContributionStatus;
  errorMessage: string | null;
  epoch: number;
  desiredEnabled: boolean;
  attempt: number;
  abortController: AbortController | null;
  activeHandle: unknown;
  latestHandle: unknown;
  loadedModule: ContributionModule | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function normalizeSelectionDirection(raw: string | null | undefined): ShellSelectionDirection {
  if (raw === 'forward' || raw === 'backward' || raw === 'none') {
    return raw;
  }
  return 'none';
}

function captureShellDraft(
  textarea: HTMLTextAreaElement,
  waitedForCompositionEnd: boolean,
): ShellDraftHandoff {
  const text = textarea.value;
  const selectionStart =
    typeof textarea.selectionStart === 'number' ? textarea.selectionStart : text.length;
  const selectionEnd =
    typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : text.length;
  const selectionDirection = normalizeSelectionDirection(textarea.selectionDirection);
  const wasFocused = typeof document !== 'undefined' && document.activeElement === textarea;

  return {
    text,
    selectionStart,
    selectionEnd,
    selectionDirection,
    wasFocused,
    capturedAtMs: Date.now(),
    waitedForCompositionEnd,
  };
}

function readViewManifest(): ViewManifest {
  const el = document.getElementById(VIEWS_SCRIPT_ID);
  if (el === null || typeof el.textContent !== 'string' || el.textContent.trim().length === 0) {
    throw new Error(`Missing #${VIEWS_SCRIPT_ID} views manifest script.`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(el.textContent);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Malformed #${VIEWS_SCRIPT_ID} JSON manifest: ${detail}`);
  }

  if (!isRecord(parsed) || !Array.isArray(parsed['items'])) {
    throw new Error(`Malformed #${VIEWS_SCRIPT_ID} manifest: expected items array.`);
  }

  const items: ViewManifestItem[] = [];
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

  if (items.length === 0) {
    throw new Error(`#${VIEWS_SCRIPT_ID} manifest contains no valid view items.`);
  }

  const defaultId =
    typeof parsed['default'] === 'string' && parsed['default'].length > 0
      ? parsed['default']
      : items[0]!.id;

  return { default: defaultId, items };
}

function withRetryParam(url: string, retryAttempt: number): string {
  if (retryAttempt <= 0) {
    return url;
  }
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}retry=${retryAttempt}`;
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

function waitForCompositionEndIfNeeded(
  textarea: HTMLTextAreaElement,
  getIsComposing: () => boolean,
): Promise<boolean> {
  if (!getIsComposing()) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    textarea.addEventListener('compositionend', () => resolve(true), { once: true });
  });
}

async function disposeContributionHandle(handle: unknown): Promise<void> {
  if (!isRecord(handle)) {
    return;
  }
  const disposeFn =
    typeof handle['dispose'] === 'function'
      ? (handle['dispose'] as () => Promise<void> | void)
      : typeof handle['unmount'] === 'function'
        ? (handle['unmount'] as () => Promise<void> | void)
        : null;
  if (disposeFn !== null) {
    await disposeFn.call(handle);
  }
}

function setComposerPhase(phase: ComposerPhase): void {
  document.documentElement.dataset.composerPhase = phase;
}

function setHandoffPhase(phase: HandoffPhase): void {
  document.documentElement.dataset.handoffPhase = phase;
}

function initComposerBoot(): void {
  const shellSection = document.getElementById(STATIC_SHELL_ID);
  const textarea = document.getElementById(DRAFT_INPUT_ID);
  const statusEl = document.getElementById(STATUS_ID);
  const errorEl = document.getElementById(ERROR_ID);
  const retryBtn = document.getElementById(RETRY_BTN_ID);
  const mountEl = document.getElementById(MOUNT_ID);
  const controlsEl = document.getElementById(CONTRIBUTION_CONTROLS_ID);

  if (!(textarea instanceof HTMLTextAreaElement) || mountEl === null) {
    return;
  }

  setComposerPhase('static-shell');
  setHandoffPhase('static-shell');

  let isComposing = false;
  textarea.addEventListener('compositionstart', () => {
    isComposing = true;
  });
  textarea.addEventListener('compositionend', () => {
    isComposing = false;
  });

  let retryAttempt = 0;
  let booting = false;
  let composerPhase: ComposerPhase = 'static-shell';
  let currentHandle: MountedComposerHandle | null = null;

  const entries: InternalContributionEntry[] = [];
  const entryMap = new Map<string, InternalContributionEntry>();
  const listeners = new Set<(items: readonly ContributionEntryState[]) => void>();

  const toSnapshotItems = (): ContributionSnapshotItem[] =>
    entries.map((entry) => ({
      id: entry.id,
      label: entry.label,
      status: entry.status,
      error: entry.errorMessage,
      epoch: entry.epoch,
      desiredEnabled: entry.desiredEnabled,
      attempt: entry.attempt,
    }));

  const updateHandoffPhase = (): void => {
    if (composerPhase === 'static-shell') {
      setHandoffPhase('static-shell');
      return;
    }
    if (composerPhase === 'loading') {
      setHandoffPhase('loading');
      return;
    }
    if (composerPhase === 'error') {
      setHandoffPhase('error');
      return;
    }
    if (entries.some((entry) => entry.status === 'error')) {
      setHandoffPhase('degraded');
      return;
    }
    if (entries.some((entry) => entry.status === 'loading')) {
      setHandoffPhase('loading');
      return;
    }
    setHandoffPhase('ready');
  };

  const notifyListeners = (): void => {
    const snapshot = toSnapshotItems();
    for (const listener of listeners) {
      listener(snapshot);
    }
    updateHandoffPhase();
  };

  const wireReadinessGlobal = (handle: unknown): void => {
    if (isRecord(handle) && typeof handle['getReadiness'] === 'function') {
      const getReadiness = handle['getReadiness'] as () => unknown;
      (window as unknown as Record<string, unknown>).__AIAPP_SHORTCUTS_READINESS__ = () =>
        getReadiness();
    }
  };

  const loadAndMountContribution = async (entry: InternalContributionEntry): Promise<void> => {
    const composerHandle = currentHandle;
    if (composerHandle === null) {
      return;
    }

    const myEpoch = entry.epoch;
    entry.abortController?.abort();
    const ac = new AbortController();
    entry.abortController = ac;
    const { signal } = ac;

    const isStale = (): boolean =>
      entry.epoch !== myEpoch || !entry.desiredEnabled || signal.aborted;

    entry.status = 'loading';
    entry.errorMessage = null;
    notifyListeners();

    try {
      let mod = entry.loadedModule;
      if (mod === null) {
        const importUrl =
          entry.attempt > 0 ? withRetryParam(entry.url, entry.attempt) : entry.url;
        const imported = (await import(/* @vite-ignore */ importUrl)) as ContributionModule;
        if (isStale()) {
          return;
        }
        mod = imported;
        entry.loadedModule = mod;
      }

      const mountContribution =
        mod.mountContribution ??
        (typeof mod.default === 'function' ? mod.default : undefined);
      if (typeof mountContribution !== 'function') {
        throw new Error(
          `Contribution module "${entry.id}" does not export mountContribution().`,
        );
      }

      if (entry.activeHandle !== null) {
        const prev = entry.activeHandle;
        entry.activeHandle = null;
        await disposeContributionHandle(prev);
        if (isStale()) {
          return;
        }
      }

      const contribHandle = await mountContribution({
        ctx: composerHandle.ctx,
        localeService: composerHandle.localeService,
        sharedModules: composerHandle.sharedModules,
        root: mountEl,
        signal,
      });

      if (isStale()) {
        await disposeContributionHandle(contribHandle);
        return;
      }

      entry.activeHandle = contribHandle;
      entry.latestHandle = contribHandle;
      composerHandle.registerMountedContribution?.(entry.id, contribHandle);
      wireReadinessGlobal(contribHandle);

      entry.status = 'enabled';
      entry.errorMessage = null;
      notifyListeners();
    } catch (err) {
      if (isStale()) {
        return;
      }
      entry.status = 'error';
      entry.errorMessage = err instanceof Error ? err.message : String(err);
      notifyListeners();
    }
  };

  const controller: ContributionController & {
    getContributions: () => ContributionSnapshotItem[];
  } = {
    getItems: () => toSnapshotItems(),
    getContributions: () => toSnapshotItems(),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    enable: async (id: string) => {
      const entry = entryMap.get(id);
      if (entry === undefined) {
        return;
      }
      if (entry.status === 'enabled' && entry.activeHandle !== null) {
        return;
      }
      entry.desiredEnabled = true;
      entry.epoch += 1;
      await loadAndMountContribution(entry);
    },
    disable: async (id: string) => {
      const entry = entryMap.get(id);
      if (entry === undefined) {
        return;
      }
      entry.desiredEnabled = false;
      entry.epoch += 1;
      entry.abortController?.abort();
      entry.abortController = null;

      const handleToDispose = entry.activeHandle;
      entry.activeHandle = null;
      if (handleToDispose !== null) {
        await disposeContributionHandle(handleToDispose);
      }
      if (!entry.desiredEnabled) {
        entry.status = 'disabled';
        entry.errorMessage = null;
        notifyListeners();
      }
    },
    retry: async (id: string) => {
      const entry = entryMap.get(id);
      if (entry === undefined) {
        return;
      }
      entry.attempt += 1;
      entry.desiredEnabled = true;
      entry.epoch += 1;
      entry.loadedModule = null;
      await loadAndMountContribution(entry);
    },
  };

  (window as unknown as Record<string, unknown>).__AIAPP_CONTRIBUTIONS__ = {
    getSnapshot: () => controller.getContributions(),
  };

  if (controlsEl !== null) {
    mountContributionControls(controlsEl, controller);
  }

  const setStatus = (message: string): void => {
    if (statusEl !== null) {
      statusEl.textContent = message;
    }
  };

  const showComposerFailure = (message: string): void => {
    composerPhase = 'error';
    setComposerPhase('error');
    setHandoffPhase('error');
    textarea.hidden = false;
    if (shellSection !== null) {
      shellSection.hidden = false;
    }
    setStatus('Failed to load official composer. Your draft is preserved above.');
    if (errorEl !== null) {
      errorEl.textContent = message;
      errorEl.hidden = false;
    }
    if (retryBtn instanceof HTMLButtonElement) {
      retryBtn.hidden = false;
      retryBtn.disabled = false;
    }
  };

  const resetContributions = async (): Promise<void> => {
    for (const entry of entries) {
      entry.desiredEnabled = false;
      entry.epoch += 1;
      entry.abortController?.abort();
      entry.abortController = null;
      const h = entry.activeHandle;
      entry.activeHandle = null;
      if (h !== null) {
        await disposeContributionHandle(h);
      }
    }
    entries.length = 0;
    entryMap.clear();
  };

  const attemptBoot = async (): Promise<void> => {
    if (booting) {
      return;
    }
    booting = true;
    const currentAttempt = retryAttempt;
    composerPhase = 'loading';
    setComposerPhase('loading');
    setHandoffPhase('loading');
    setStatus(
      currentAttempt === 0
        ? 'Static shell ready. Loading official composer...'
        : `Retrying official composer load (attempt ${currentAttempt + 1})...`,
    );

    if (errorEl !== null) {
      errorEl.hidden = true;
      errorEl.textContent = '';
    }
    if (retryBtn instanceof HTMLButtonElement) {
      retryBtn.disabled = true;
    }

    try {
      const manifest = readViewManifest();
      const defaultItem =
        manifest.items.find((item) => item.id === manifest.default) ?? manifest.items[0];
      if (defaultItem === undefined) {
        throw new Error(`Missing default view "${manifest.default}" in #${VIEWS_SCRIPT_ID}.`);
      }

      await resetContributions();

      if (currentHandle !== null) {
        try {
          await currentHandle.unmount();
        } catch {
          // Best-effort cleanup before remount.
        }
        currentHandle = null;
      }

      const defaultUrl = withRetryParam(defaultItem.url, currentAttempt);
      const defaultMod = (await import(/* @vite-ignore */ defaultUrl)) as ComposerViewModule;
      const mountFn = defaultMod.mountOfficialComposer ?? defaultMod.mount;
      if (typeof mountFn !== 'function') {
        throw new Error(
          `Default view "${defaultItem.id}" does not export mountOfficialComposer() or mount().`,
        );
      }

      const waitedForCompositionEnd = await waitForCompositionEndIfNeeded(
        textarea,
        () => isComposing,
      );
      const initialDraft = captureShellDraft(textarea, waitedForCompositionEnd);

      const handle = await mountFn(mountEl, { initialDraft });
      currentHandle = handle;

      // Hide the static shell textarea immediately once DraftEditor mounts cleanly.
      composerPhase = 'ready';
      setComposerPhase('ready');
      textarea.hidden = true;
      if (shellSection !== null) {
        shellSection.hidden = true;
      }
      if (retryBtn instanceof HTMLButtonElement) {
        retryBtn.hidden = true;
      }

      const contributionItems = manifest.items.filter((item) => item.id !== manifest.default);
      for (const item of contributionItems) {
        const entry: InternalContributionEntry = {
          id: item.id,
          label: item.label,
          url: item.url,
          status: 'loading',
          errorMessage: null,
          epoch: 1,
          desiredEnabled: true,
          attempt: 0,
          abortController: null,
          activeHandle: null,
          latestHandle: null,
          loadedModule: null,
        };
        entries.push(entry);
        entryMap.set(entry.id, entry);
      }

      notifyListeners();

      // Load optional contributions asynchronously without blocking composer readiness.
      for (const entry of entries) {
        void loadAndMountContribution(entry);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      showComposerFailure(message);
    } finally {
      booting = false;
    }
  };

  if (retryBtn instanceof HTMLButtonElement) {
    retryBtn.addEventListener('click', () => {
      retryAttempt += 1;
      void attemptBoot();
    });
  }

  scheduleAfterFirstPaint(() => {
    void attemptBoot();
  });
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initComposerBoot, { once: true });
  } else {
    initComposerBoot();
  }
}
