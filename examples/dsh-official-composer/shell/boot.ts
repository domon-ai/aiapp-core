import { captureShellDraft, type ShellDraftHandoff } from './handoff.ts';

interface OfficialComposerModule {
  mountOfficialComposer?: (
    rootEl: HTMLElement,
    options?: { initialDraft?: ShellDraftHandoff; hostEndpoint?: string },
  ) => Promise<unknown> | unknown;
  mount?: (
    rootEl: HTMLElement,
    options?: { initialDraft?: ShellDraftHandoff; hostEndpoint?: string },
  ) => Promise<unknown> | unknown;
}

const VIEWS_SCRIPT_ID = 'aiapp-views';
const STATIC_SHELL_ID = 'static-shell';
const DRAFT_INPUT_ID = 'shell-draft-input';
const STATUS_ID = 'shell-status';
const ERROR_ID = 'shell-error';
const RETRY_BTN_ID = 'shell-retry-btn';
const MOUNT_ID = 'composer-mount';

interface ViewManifestItem {
  id: string;
  label: string;
  url: string;
}

interface ViewManifest {
  default: string;
  items: ViewManifestItem[];
}

function resolveBaseViewUrl(): string {
  const el = document.getElementById(VIEWS_SCRIPT_ID);
  if (el !== null && typeof el.textContent === 'string' && el.textContent.trim().length > 0) {
    try {
      const parsed = JSON.parse(el.textContent) as Partial<ViewManifest>;
      if (Array.isArray(parsed.items) && parsed.items.length > 0) {
        const match =
          parsed.items.find((item) => item?.id === parsed.default) ?? parsed.items[0];
        if (match && typeof match.url === 'string' && match.url.length > 0) {
          return match.url;
        }
      }
    } catch {
      // Fall back to ./view.js if #aiapp-views is malformed.
    }
  }
  return './view.js';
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
  // DOM-level composition deferral: wait for the browser's `compositionend` event
  // before capturing and handing off the textarea draft. Note that automated tests
  // can only exercise synthetic DOM composition events and do not prove real OS IME.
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

  const setStatus = (message: string): void => {
    if (statusEl !== null) {
      statusEl.textContent = message;
    }
  };

  const showFailure = (message: string): void => {
    document.documentElement.dataset.composerBootPhase = 'load-failed';
    // Keep the static shell textarea visible and editable with the user's draft intact.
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

  const attemptBoot = async (): Promise<void> => {
    if (booting) {
      return;
    }
    booting = true;
    const currentAttempt = retryAttempt;
    document.documentElement.dataset.composerBootPhase = 'loading';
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
      const viewUrl = buildViewUrl(resolveBaseViewUrl(), currentAttempt);
      const mod = (await import(/* @vite-ignore */ viewUrl)) as OfficialComposerModule;
      const mountFn = mod.mountOfficialComposer ?? mod.mount;
      if (typeof mountFn !== 'function') {
        throw new Error('Official composer module does not export mountOfficialComposer()');
      }

      const waitedForCompositionEnd = await waitForCompositionEndIfNeeded(
        textarea,
        () => isComposing,
      );
      const initialDraft = captureShellDraft(textarea, waitedForCompositionEnd);

      await mountFn(mountEl, { initialDraft });

      // Hide the static shell textarea only after the official editor mounts cleanly.
      textarea.hidden = true;
      if (shellSection !== null) {
        shellSection.hidden = true;
      }
      if (retryBtn instanceof HTMLButtonElement) {
        retryBtn.hidden = true;
      }
      document.documentElement.dataset.composerBootPhase = 'ready';
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      showFailure(message);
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

  void attemptBoot();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initComposerBoot, { once: true });
} else {
  initComposerBoot();
}
