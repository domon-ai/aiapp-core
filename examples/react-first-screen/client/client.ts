import {
  callHostAnalyzeDraft,
  captureServerTimingIdentity,
  type HostAnalyzeResult,
} from './handoff.js';

const VIEWS_SCRIPT_ID = 'aiapp-views';
const REACT_VIEW_ID = 'react-app';

interface ViewManifestItem {
  id: string;
  label: string;
  url: string;
}

interface ViewManifest {
  default: string;
  items: ViewManifestItem[];
}

export interface MountReactWorkspaceOptions {
  mountEl: HTMLElement;
  staticShellEl: HTMLElement | null;
  deferredUrls: Record<string, string>;
  callHostAnalyzeDraft: (text: string) => Promise<HostAnalyzeResult>;
}

interface ReactWorkspaceModule {
  mountReactWorkspace?: (options: MountReactWorkspaceOptions) => void | (() => void);
}

function readViewManifest(): ViewManifest | null {
  const el = document.getElementById(VIEWS_SCRIPT_ID);
  if (el === null || el.textContent === null) {
    return null;
  }
  try {
    const parsed = JSON.parse(el.textContent) as Partial<ViewManifest>;
    if (!Array.isArray(parsed.items)) {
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
    return {
      default: typeof parsed.default === 'string' ? parsed.default : REACT_VIEW_ID,
      items,
    };
  } catch {
    return null;
  }
}

function setBootStatus(text: string): void {
  const statusEl = document.getElementById('boot-status');
  if (statusEl !== null) {
    statusEl.textContent = text;
  }
}

function withRetryParam(url: string, attempt: number): string {
  if (attempt <= 0) {
    return url;
  }
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}retry=${attempt}`;
}

function renderRetryButton(onRetry: () => void): void {
  const retrySlot = document.getElementById('retry-slot');
  if (retrySlot === null) {
    return;
  }
  retrySlot.replaceChildren();
  const btn = document.createElement('button');
  btn.id = 'boot-retry-btn';
  btn.type = 'button';
  btn.textContent = 'Retry Interactive Workspace';
  btn.addEventListener('click', onRetry, { once: true });
  retrySlot.appendChild(btn);
}

function clearRetrySlot(): void {
  const retrySlot = document.getElementById('retry-slot');
  if (retrySlot !== null) {
    retrySlot.replaceChildren();
  }
}

function bootstrap(): void {
  captureServerTimingIdentity();

  const manifest = readViewManifest();
  const mountEl = document.getElementById('react-mount');
  const staticShellEl = document.getElementById('static-shell');

  if (manifest === null || mountEl === null) {
    document.documentElement.dataset.aiappBootPhase = 'load-failed';
    setBootStatus('Failed to initialize workspace: missing views manifest or mount element.');
    return;
  }

  const reactItem =
    manifest.items.find((item) => item.id === REACT_VIEW_ID) ??
    manifest.items.find((item) => item.id === manifest.default);

  if (reactItem === undefined) {
    document.documentElement.dataset.aiappBootPhase = 'load-failed';
    setBootStatus('Failed to initialize workspace: react-app view entry not found.');
    return;
  }

  const deferredUrls: Record<string, string> = {};
  for (const item of manifest.items) {
    if (item.id !== reactItem.id) {
      deferredUrls[item.id] = item.url;
    }
  }

  const loadReactWorkspace = async (attempt: number): Promise<void> => {
    document.documentElement.dataset.aiappBootPhase = 'loading-react';
    clearRetrySlot();
    setBootStatus(
      attempt > 0
        ? `Retrying interactive React workspace (attempt ${attempt + 1})...`
        : 'Loading interactive React workspace...',
    );

    const viewUrl = withRetryParam(reactItem.url, attempt);
    try {
      const mod = (await import(viewUrl)) as ReactWorkspaceModule;
      if (typeof mod.mountReactWorkspace !== 'function') {
        throw new Error('react-app module does not export mountReactWorkspace');
      }
      mod.mountReactWorkspace({
        mountEl,
        staticShellEl,
        deferredUrls,
        callHostAnalyzeDraft,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      document.documentElement.dataset.aiappBootPhase = 'load-failed';
      setBootStatus(`Interactive workspace failed to load: ${message}`);
      renderRetryButton(() => {
        void loadReactWorkspace(attempt + 1);
      });
      window.dispatchEvent(
        new CustomEvent('aiapp:boot-failed', {
          detail: { attempt, error: message },
        }),
      );
    }
  };

  void loadReactWorkspace(0);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
} else {
  bootstrap();
}
