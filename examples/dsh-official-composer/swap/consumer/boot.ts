import type {
  SwappableViewDraft,
  SwappableViewHandle,
  SwappableViewModule,
} from './contract.ts';

const VIEWS_SCRIPT_ID = 'aiapp-views';
const STATIC_SHELL_ID = 'static-shell';
const DRAFT_INPUT_ID = 'shell-draft-input';
const STATUS_ID = 'shell-status';
const ERROR_ID = 'shell-error';
const RETRY_BTN_ID = 'shell-retry-btn';
const MOUNT_ID = 'composer-mount';
const DEFAULT_VIEW_ID = 'official-composer';
const DEFAULT_VIEW_URL = './view.js';

interface ViewManifestItem {
  id: string;
  label: string;
  url: string;
}

interface ViewManifest {
  default: string;
  items: ViewManifestItem[];
}

function parseViewManifest(): ViewManifest {
  const fallback: ViewManifest = {
    default: DEFAULT_VIEW_ID,
    items: [{ id: DEFAULT_VIEW_ID, label: 'Official Composer', url: DEFAULT_VIEW_URL }],
  };

  const el = document.getElementById(VIEWS_SCRIPT_ID);
  if (el === null || typeof el.textContent !== 'string' || el.textContent.trim().length === 0) {
    return fallback;
  }

  try {
    const parsed = JSON.parse(el.textContent) as Partial<ViewManifest>;
    if (!Array.isArray(parsed.items)) {
      return fallback;
    }
    const items = parsed.items.filter(
      (item): item is ViewManifestItem =>
        Boolean(item) &&
        typeof item.id === 'string' &&
        item.id.length > 0 &&
        typeof item.label === 'string' &&
        item.label.length > 0 &&
        typeof item.url === 'string' &&
        item.url.length > 0,
    );
    if (items.length === 0) {
      return fallback;
    }
    const defaultItem = items.find((item) => item.id === parsed.default) ?? items[0];
    return {
      default: defaultItem.id,
      items,
    };
  } catch {
    return fallback;
  }
}

function buildViewUrl(baseUrl: string, retryAttempt: number): string {
  if (retryAttempt <= 0) {
    return baseUrl;
  }
  const sep = baseUrl.includes('?') ? '&' : '?';
  return `${baseUrl}${sep}retry=${retryAttempt}`;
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

function captureTextareaDraft(
  textarea: HTMLTextAreaElement,
  waitedForCompositionEnd: boolean,
): SwappableViewDraft {
  const text = textarea.value;
  const selectionStart =
    typeof textarea.selectionStart === 'number' ? textarea.selectionStart : text.length;
  const selectionEnd =
    typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : text.length;
  const wasFocused = document.activeElement === textarea;

  return {
    text,
    selectionStart,
    selectionEnd,
    wasFocused,
    capturedAtMs: Date.now(),
    waitedForCompositionEnd,
  };
}

function clampOffset(value: number, max: number): number {
  if (!Number.isFinite(value)) {
    return max;
  }
  return Math.max(0, Math.min(max, Math.trunc(value)));
}

function captureActiveViewDraft(
  mountEl: HTMLElement,
  activeHandle: SwappableViewHandle,
): SwappableViewDraft {
  const text = activeHandle.getDraftText();
  let selectionStart = text.length;
  let selectionEnd = text.length;
  let wasFocused = false;

  const inputEl = mountEl.querySelector<HTMLElement>('[data-composer-input]');
  const activeEl = document.activeElement;
  if (inputEl !== null && activeEl !== null && (activeEl === inputEl || inputEl.contains(activeEl))) {
    wasFocused = true;
    if (inputEl instanceof HTMLTextAreaElement || inputEl instanceof HTMLInputElement) {
      const rawStart = typeof inputEl.selectionStart === 'number' ? inputEl.selectionStart : text.length;
      const rawEnd = typeof inputEl.selectionEnd === 'number' ? inputEl.selectionEnd : text.length;
      selectionStart = clampOffset(Math.min(rawStart, rawEnd), text.length);
      selectionEnd = clampOffset(Math.max(rawStart, rawEnd), text.length);
    } else {
      const selection = window.getSelection();
      if (selection !== null && selection.rangeCount > 0) {
        const range = selection.getRangeAt(0);
        if (inputEl.contains(range.startContainer) && inputEl.contains(range.endContainer)) {
          const startRange = document.createRange();
          startRange.selectNodeContents(inputEl);
          startRange.setEnd(range.startContainer, range.startOffset);
          const endRange = document.createRange();
          endRange.selectNodeContents(inputEl);
          endRange.setEnd(range.endContainer, range.endOffset);
          const rawStart = startRange.toString().length;
          const rawEnd = endRange.toString().length;
          selectionStart = clampOffset(Math.min(rawStart, rawEnd), text.length);
          selectionEnd = clampOffset(Math.max(rawStart, rawEnd), text.length);
        }
      }
    }
  }

  return {
    text,
    selectionStart,
    selectionEnd,
    wasFocused,
    capturedAtMs: Date.now(),
    waitedForCompositionEnd: false,
  };
}

function focusMountedView(slot: HTMLElement): void {
  const target =
    slot.querySelector<HTMLElement>('[data-composer-input]') ??
    slot.querySelector<HTMLElement>('[data-swap-view-id]');
  if (target === null) {
    return;
  }
  if (!target.hasAttribute('tabindex') && target.tabIndex < 0) {
    target.tabIndex = -1;
  }
  target.focus();
}

function isValidHandle(candidate: unknown): candidate is SwappableViewHandle {
  return (
    typeof candidate === 'object' &&
    candidate !== null &&
    typeof (candidate as SwappableViewHandle).unmount === 'function' &&
    typeof (candidate as SwappableViewHandle).getDraftText === 'function'
  );
}

async function importAndMountView(
  viewUrl: string,
  slot: HTMLElement,
  initialDraft: SwappableViewDraft,
  onReturnToEditor: () => void,
): Promise<SwappableViewHandle> {
  const mod = (await import(/* @vite-ignore */ viewUrl)) as SwappableViewModule;
  const mountFn = mod.mount ?? mod.mountOfficialComposer;
  if (typeof mountFn !== 'function') {
    throw new Error(`View module "${viewUrl}" does not export mount()`);
  }
  const handle = await mountFn(slot, {
    initialDraft,
    onReturnToEditor,
  });
  if (!isValidHandle(handle)) {
    throw new Error(`View module "${viewUrl}" did not return a valid SwappableViewHandle`);
  }
  return handle;
}

function initComposerSwapShell(): void {
  const shellSection = document.getElementById(STATIC_SHELL_ID);
  const textarea = document.getElementById(DRAFT_INPUT_ID);
  const statusEl = document.getElementById(STATUS_ID);
  const errorEl = document.getElementById(ERROR_ID);
  const retryBtn = document.getElementById(RETRY_BTN_ID);
  const mountEl = document.getElementById(MOUNT_ID);
  const swapBar = document.querySelector<HTMLElement>('[data-swap-bar]');
  const swapErrorEl = document.querySelector<HTMLElement>('[data-swap-error]');

  if (!(textarea instanceof HTMLTextAreaElement) || mountEl === null) {
    return;
  }

  const manifest = parseViewManifest();
  const retryCounts = new Map<string, number>();

  let isComposing = false;
  textarea.addEventListener('compositionstart', () => {
    isComposing = true;
  });
  textarea.addEventListener('compositionend', () => {
    isComposing = false;
  });

  let activeHandle: SwappableViewHandle | null = null;
  let activeViewId: string | null = null;
  let booting = false;
  let switching = false;

  const setStatus = (message: string): void => {
    if (statusEl !== null) {
      statusEl.textContent = message;
    }
  };

  const clearSwapError = (): void => {
    if (swapErrorEl !== null) {
      swapErrorEl.textContent = '';
      swapErrorEl.hidden = true;
    }
  };

  const showSwapError = (message: string): void => {
    if (swapErrorEl !== null) {
      swapErrorEl.textContent = message;
      swapErrorEl.hidden = false;
    }
  };

  const updateSwapButtons = (currentViewId: string | null): void => {
    if (swapBar === null) {
      return;
    }
    const buttons = swapBar.querySelectorAll<HTMLButtonElement>('[data-swap-btn]');
    for (const btn of buttons) {
      const isActive = currentViewId !== null && btn.dataset.swapBtn === currentViewId;
      btn.dataset.activeView = isActive ? 'true' : 'false';
      btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    }
  };

  const renderSwapBar = (): void => {
    if (swapBar === null) {
      return;
    }
    swapBar.replaceChildren();
    for (const item of manifest.items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.swapBtn = item.id;
      btn.dataset.activeView = 'false';
      btn.setAttribute('aria-pressed', 'false');
      btn.textContent = item.label;
      btn.addEventListener('click', () => {
        void switchToView(item.id);
      });
      swapBar.appendChild(btn);
    }
  };

  const showBootFailure = (message: string): void => {
    document.documentElement.dataset.composerBootPhase = 'load-failed';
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

  const switchToView = async (targetId: string): Promise<void> => {
    if (booting || switching || activeHandle === null || targetId === activeViewId) {
      return;
    }
    const target = manifest.items.find((item) => item.id === targetId);
    if (target === undefined) {
      showSwapError(`Unknown view "${targetId}".`);
      return;
    }

    switching = true;
    const retryCount = retryCounts.get(target.id) ?? 0;
    const nextSlot = document.createElement('div');

    try {
      // 1. Capture live draft & selection BEFORE unmounting or mutating active view.
      const initialDraft = captureActiveViewDraft(mountEl, activeHandle);

      // 2. Dynamically import & mount into detached staging slot.
      const nextHandle = await importAndMountView(
        buildViewUrl(target.url, retryCount),
        nextSlot,
        initialDraft,
        () => {
          void switchToView(manifest.default);
        },
      );

      // 4. Success: unmount previous view, swap nextSlot into #composer-mount, focus & update UI.
      const previousHandle = activeHandle;
      previousHandle.unmount();

      mountEl.replaceChildren(nextSlot);
      activeHandle = nextHandle;
      activeViewId = target.id;
      retryCounts.delete(target.id);

      document.documentElement.dataset.activeSwapView = target.id;
      clearSwapError();
      updateSwapButtons(target.id);
      focusMountedView(nextSlot);
    } catch (err) {
      // 3. Failure atomicity: discard nextSlot, keep activeHandle mounted & editable.
      nextSlot.remove();
      retryCounts.set(target.id, retryCount + 1);
      const message = err instanceof Error ? err.message : String(err);
      showSwapError(`Failed to switch to "${target.label}": ${message}`);
    } finally {
      switching = false;
    }
  };

  const attemptInitialBoot = async (): Promise<void> => {
    if (booting) {
      return;
    }
    const defaultView =
      manifest.items.find((item) => item.id === manifest.default) ?? manifest.items[0];
    if (defaultView === undefined) {
      return;
    }

    booting = true;
    const retryCount = retryCounts.get(defaultView.id) ?? 0;
    document.documentElement.dataset.composerBootPhase = 'loading';
    setStatus(
      retryCount === 0
        ? 'Static shell ready. Loading official composer...'
        : `Retrying official composer load (attempt ${retryCount + 1})...`,
    );

    if (errorEl !== null) {
      errorEl.hidden = true;
      errorEl.textContent = '';
    }
    if (retryBtn instanceof HTMLButtonElement) {
      retryBtn.disabled = true;
    }

    const initialSlot = document.createElement('div');

    try {
      const waitedForCompositionEnd = await waitForCompositionEndIfNeeded(
        textarea,
        () => isComposing,
      );
      const initialDraft = captureTextareaDraft(textarea, waitedForCompositionEnd);

      const handle = await importAndMountView(
        buildViewUrl(defaultView.url, retryCount),
        initialSlot,
        initialDraft,
        () => {
          void switchToView(manifest.default);
        },
      );

      mountEl.replaceChildren(initialSlot);
      activeHandle = handle;
      activeViewId = defaultView.id;
      retryCounts.delete(defaultView.id);

      // Hide static shell only after clean mount.
      textarea.hidden = true;
      if (shellSection !== null) {
        shellSection.hidden = true;
      }
      if (retryBtn instanceof HTMLButtonElement) {
        retryBtn.hidden = true;
      }

      document.documentElement.dataset.composerBootPhase = 'ready';
      document.documentElement.dataset.activeSwapView = defaultView.id;
      clearSwapError();
      updateSwapButtons(defaultView.id);
    } catch (err) {
      initialSlot.remove();
      retryCounts.set(defaultView.id, retryCount + 1);
      const message = err instanceof Error ? err.message : String(err);
      showBootFailure(message);
    } finally {
      booting = false;
    }
  };

  renderSwapBar();

  if (retryBtn instanceof HTMLButtonElement) {
    retryBtn.addEventListener('click', () => {
      void attemptInitialBoot();
    });
  }

  void attemptInitialBoot();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initComposerSwapShell, { once: true });
} else {
  initComposerSwapShell();
}
