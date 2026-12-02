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
 * - Imports and mounts the `default` view (`composer`), hiding `#static-shell`
 *   ONLY after `DraftEditor` mounts.
 * - Declaration-driven contribution loading: dynamically imports every item in
 *   `manifest.items` where `item.id !== manifest.default` and calls
 *   `mod.mountContribution({ ctx, localeService, sharedModules, root })`
 *   automatically during boot (zero extra requests when none are declared).
 * - Sets `document.documentElement.dataset.handoffPhase = 'ready'` once the
 *   default view and all declared contributions mount (with retry UI on error).
 */

export const VIEWS_SCRIPT_ID = 'aiapp-views' as const;
const STATIC_SHELL_ID = 'static-shell';
const DRAFT_INPUT_ID = 'shell-draft-input';
const STATUS_ID = 'shell-status';
const ERROR_ID = 'shell-error';
const RETRY_BTN_ID = 'shell-retry-btn';
const MOUNT_ID = 'composer-mount';

export type ShellSelectionDirection = 'forward' | 'backward' | 'none';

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
  }) => Promise<unknown> | unknown;
  default?: (args: {
    ctx: unknown;
    localeService: unknown;
    sharedModules: Record<string, unknown>;
    root: HTMLElement;
  }) => Promise<unknown> | unknown;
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
      : items[0].id;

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

function initComposerBoot(): void {
  const shellSection = document.getElementById(STATIC_SHELL_ID);
  const textarea = document.getElementById(DRAFT_INPUT_ID);
  const statusEl = document.getElementById(STATUS_ID);
  const errorEl = document.getElementById(ERROR_ID);
  const retryBtn = document.getElementById(RETRY_BTN_ID);
  const mountEl = document.getElementById(MOUNT_ID);

  if (!(textarea instanceof HTMLTextAreaElement) || mountEl === null) {
    return;
  }

  let isComposing = false;
  textarea.addEventListener('compositionstart', () => {
    isComposing = true;
  });
  textarea.addEventListener('compositionend', () => {
    isComposing = false;
  });

  let retryAttempt = 0;
  let booting = false;
  let currentHandle: MountedComposerHandle | null = null;

  const setStatus = (message: string): void => {
    if (statusEl !== null) {
      statusEl.textContent = message;
    }
  };

  const showFailure = (message: string, keepStaticShellVisible: boolean): void => {
    document.documentElement.dataset.handoffPhase = 'error';
    if (keepStaticShellVisible) {
      textarea.hidden = false;
      if (shellSection !== null) {
        shellSection.hidden = false;
      }
      setStatus('Failed to load official composer. Your draft is preserved above.');
    } else {
      setStatus('Failed to load declared contribution module.');
    }
    if (errorEl !== null) {
      errorEl.textContent = message;
      errorEl.hidden = false;
    }
    if (retryBtn instanceof HTMLButtonElement) {
      retryBtn.hidden = false;
      retryBtn.disabled = false;
    }
  };

  const attemptBoot = async (): Promise<void> => {
    if (booting) {
      return;
    }
    booting = true;
    const currentAttempt = retryAttempt;
    let defaultMounted = false;
    document.documentElement.dataset.handoffPhase = 'loading';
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
      defaultMounted = true;

      // Hide the static shell textarea only after the official DraftEditor mounts cleanly.
      textarea.hidden = true;
      if (shellSection !== null) {
        shellSection.hidden = true;
      }

      const contributionItems = manifest.items.filter((item) => item.id !== manifest.default);
      for (const item of contributionItems) {
        const contribUrl = withRetryParam(item.url, currentAttempt);
        const contribMod = (await import(/* @vite-ignore */ contribUrl)) as ContributionModule;
        const mountContribution =
          contribMod.mountContribution ??
          (typeof contribMod.default === 'function' ? contribMod.default : undefined);
        if (typeof mountContribution !== 'function') {
          throw new Error(
            `Contribution module "${item.id}" does not export mountContribution().`,
          );
        }
        const contribHandle = await mountContribution({
          ctx: handle.ctx,
          localeService: handle.localeService,
          sharedModules: handle.sharedModules,
          root: mountEl,
        });
        handle.registerMountedContribution?.(item.id, contribHandle);
        if (
          isRecord(contribHandle) &&
          typeof contribHandle['getReadiness'] === 'function'
        ) {
          const getReadiness = contribHandle['getReadiness'] as () => unknown;
          (window as unknown as Record<string, unknown>).__AIAPP_SHORTCUTS_READINESS__ =
            () => getReadiness();
        }
      }

      if (retryBtn instanceof HTMLButtonElement) {
        retryBtn.hidden = true;
      }
      document.documentElement.dataset.handoffPhase = 'ready';
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      showFailure(message, !defaultMounted);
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
