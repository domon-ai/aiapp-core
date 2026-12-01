import type { Context } from '@deepseek-ai/cordis';
import { captureShellDraft, type ShellDraftHandoff } from './handoff.ts';
import { appendPhaseTimeline, initPhaseTimeline } from './timeline.ts';

type StartupMode = 'adapter' | 'reference';

interface OfficialIdleComposerHandle {
  ctx: Context;
  unmount: () => void;
  getDraftText: () => string;
}

interface OfficialIdleComposerModule {
  mountOfficialIdleComposer?: (
    rootEl: HTMLElement,
    options?: {
      initialDraft?: ShellDraftHandoff;
      hostEndpoint?: string;
      onBeforeUiMount?: (ctx: Context) => Promise<void> | void;
    },
  ) => Promise<OfficialIdleComposerHandle> | OfficialIdleComposerHandle;
  mount?: (
    rootEl: HTMLElement,
    options?: {
      initialDraft?: ShellDraftHandoff;
      hostEndpoint?: string;
      onBeforeUiMount?: (ctx: Context) => Promise<void> | void;
    },
  ) => Promise<OfficialIdleComposerHandle> | OfficialIdleComposerHandle;
}

interface IdleResourcesContributionModule {
  installOfficialResourcesContribution?: (ctx: Context) => Promise<unknown> | unknown;
}

interface ViewManifestItem {
  id: string;
  label: string;
  url: string;
}

interface ViewManifest {
  default: string;
  items: ViewManifestItem[];
}

const VIEWS_SCRIPT_ID = 'aiapp-views';
const COMPOSER_VIEW_ID = 'composer-critical';
const IDLE_RESOURCES_VIEW_ID = 'idle-resources-plugin';
const STATIC_SHELL_ID = 'static-shell';
const DRAFT_INPUT_ID = 'shell-draft-input';
const STATUS_ID = 'shell-status';
const ERROR_ID = 'shell-error';
const RETRY_BTN_ID = 'shell-retry-btn';
const MOUNT_ID = 'composer-mount';

function resolveStartupMode(): StartupMode {
  const params = new URLSearchParams(window.location.search);
  return params.get('mode') === 'reference' ? 'reference' : 'adapter';
}

function resolveViewUrls(): { composerUrl: string; idleResourcesUrl: string } {
  let composerUrl = './composer-view.js';
  let idleResourcesUrl = '../contributions/idle-resources.js';

  const el = document.getElementById(VIEWS_SCRIPT_ID);
  if (el !== null && typeof el.textContent === 'string' && el.textContent.trim().length > 0) {
    try {
      const parsed = JSON.parse(el.textContent) as Partial<ViewManifest>;
      if (Array.isArray(parsed.items)) {
        const composerItem =
          parsed.items.find((item) => item?.id === COMPOSER_VIEW_ID) ??
          parsed.items.find((item) => item?.id === parsed.default);
        if (composerItem && typeof composerItem.url === 'string' && composerItem.url.length > 0) {
          composerUrl = composerItem.url;
        }
        const resourcesItem = parsed.items.find((item) => item?.id === IDLE_RESOURCES_VIEW_ID);
        if (resourcesItem && typeof resourcesItem.url === 'string' && resourcesItem.url.length > 0) {
          idleResourcesUrl = resourcesItem.url;
        }
      }
    } catch {
      // Fall back to default relative URLs if #aiapp-views is malformed.
    }
  }

  return { composerUrl, idleResourcesUrl };
}

function buildRetryUrl(baseUrl: string, retryAttempt: number): string {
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

function scheduleIdleBackfill(task: () => void): void {
  const scheduleTimer = () => {
    window.setTimeout(task, 0);
  };
  if (typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => {
      scheduleTimer();
    });
  } else {
    scheduleTimer();
  }
}

function initIdleStartupBoot(): void {
  const mode = resolveStartupMode();
  document.documentElement.dataset.startupMode = mode;
  initPhaseTimeline(['static-shell']);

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

  const retireStaticShell = (): void => {
    textarea.hidden = true;
    if (shellSection !== null) {
      shellSection.hidden = true;
    }
    if (retryBtn instanceof HTMLButtonElement) {
      retryBtn.hidden = true;
    }
    document.documentElement.dataset.composerBootPhase = 'ready';
    document.documentElement.dataset.editorReady = 'true';
    appendPhaseTimeline('editor-ready');
  };

  const showFailure = (message: string): void => {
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
      const { composerUrl, idleResourcesUrl } = resolveViewUrls();
      const targetComposerUrl = buildRetryUrl(composerUrl, currentAttempt);

      if (mode === 'reference') {
        const [composerMod, resourcesMod] = await Promise.all([
          import(/* @vite-ignore */ targetComposerUrl) as Promise<OfficialIdleComposerModule>,
          import(/* @vite-ignore */ idleResourcesUrl) as Promise<IdleResourcesContributionModule>,
        ]);
        const mountFn = composerMod.mountOfficialIdleComposer ?? composerMod.mount;
        if (typeof mountFn !== 'function') {
          throw new Error('Official composer module does not export mountOfficialIdleComposer()');
        }
        const installFn = resourcesMod.installOfficialResourcesContribution;
        if (typeof installFn !== 'function') {
          throw new Error(
            'Idle resources module does not export installOfficialResourcesContribution()',
          );
        }

        const waitedForCompositionEnd = await waitForCompositionEndIfNeeded(
          textarea,
          () => isComposing,
        );
        const initialDraft = captureShellDraft(textarea, waitedForCompositionEnd);

        await mountFn(mountEl, {
          initialDraft,
          onBeforeUiMount: async (ctx) => {
            await installFn(ctx);
          },
        });

        retireStaticShell();
        return;
      }

      // Adapter mode: mount composer-critical FIRST, then schedule zero-click idle backfill.
      const composerMod = (await import(
        /* @vite-ignore */ targetComposerUrl
      )) as OfficialIdleComposerModule;
      const mountFn = composerMod.mountOfficialIdleComposer ?? composerMod.mount;
      if (typeof mountFn !== 'function') {
        throw new Error('Official composer module does not export mountOfficialIdleComposer()');
      }

      const waitedForCompositionEnd = await waitForCompositionEndIfNeeded(
        textarea,
        () => isComposing,
      );
      const initialDraft = captureShellDraft(textarea, waitedForCompositionEnd);

      const handle = await mountFn(mountEl, { initialDraft });
      retireStaticShell();

      scheduleIdleBackfill(() => {
        document.documentElement.dataset.idleStartSignal = 'true';
        appendPhaseTimeline('idle-start-signal');

        void (async () => {
          try {
            const resourcesMod = (await import(
              /* @vite-ignore */ idleResourcesUrl
            )) as IdleResourcesContributionModule;
            const installFn = resourcesMod.installOfficialResourcesContribution;
            if (typeof installFn !== 'function') {
              throw new Error(
                'Idle resources module does not export installOfficialResourcesContribution()',
              );
            }
            await installFn(handle.ctx);
          } catch (idleErr) {
            const idleMsg = idleErr instanceof Error ? idleErr.message : String(idleErr);
            document.documentElement.dataset.idleBackfillError = idleMsg;
          }
        })();
      });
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
  document.addEventListener('DOMContentLoaded', initIdleStartupBoot, { once: true });
} else {
  initIdleStartupBoot();
}
