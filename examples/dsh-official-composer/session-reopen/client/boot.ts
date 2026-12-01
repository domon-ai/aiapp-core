interface SessionReopenViewModule {
  mount?: (rootEl: HTMLElement) => Promise<unknown> | unknown;
  mountSessionReopenView?: (rootEl: HTMLElement) => Promise<unknown> | unknown;
}

const VIEWS_SCRIPT_ID = 'aiapp-views';
const STATUS_ID = 'shell-status';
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

function resolveDefaultViewUrl(): string {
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

async function initSessionReopenBoot(): Promise<void> {
  const statusEl = document.getElementById(STATUS_ID);
  const mountEl = document.getElementById(MOUNT_ID);

  if (mountEl === null) {
    return;
  }

  document.documentElement.dataset.sessionReopenPhase = 'loading';
  if (statusEl !== null) {
    statusEl.textContent = '正在加载视图模块...';
  }

  try {
    const viewUrl = resolveDefaultViewUrl();
    const mod = (await import(/* @vite-ignore */ viewUrl)) as SessionReopenViewModule;
    const mountFn = mod.mount ?? mod.mountSessionReopenView;
    if (typeof mountFn !== 'function') {
      throw new Error('Session reopen view module does not export mount()');
    }

    await mountFn(mountEl);

    if (statusEl !== null) {
      statusEl.textContent = '公开着陆页已就绪（冷启动零 /host 请求）。';
    }
    document.documentElement.dataset.sessionReopenPhase = 'ready';
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    document.documentElement.dataset.sessionReopenPhase = 'load-failed';
    if (statusEl !== null) {
      statusEl.textContent = `视图加载失败: ${message}`;
    }
  }
}

if (document.readyState === 'loading') {
  document.addEventListener(
    'DOMContentLoaded',
    () => {
      void initSessionReopenBoot();
    },
    { once: true },
  );
} else {
  void initSessionReopenBoot();
}
