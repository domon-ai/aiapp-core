export interface ViewManifestItem {
  id: string;
  label: string;
  url: string;
}

export interface ViewManifest {
  default: string;
  items: ViewManifestItem[];
}

export interface AdapterBootModule {
  mount(options: {
    mountEl: HTMLElement;
    views: ViewManifestItem[];
  }): void | (() => void) | Promise<void | (() => void)>;
}

const VIEWS_SCRIPT_ID = 'aiapp-views';
const MOUNT_ELEMENT_ID = 'dsh-adapter-mount';
const BOOT_STATUS_ID = 'boot-status';
const RETRY_SLOT_ID = 'retry-slot';
const RETRY_BUTTON_ID = 'boot-retry-btn';

function readViewManifest(): ViewManifest | null {
  const el = document.getElementById(VIEWS_SCRIPT_ID);
  if (el === null || typeof el.textContent !== 'string') {
    return null;
  }
  try {
    const parsed = JSON.parse(el.textContent) as Partial<ViewManifest>;
    if (
      typeof parsed.default !== 'string' ||
      !Array.isArray(parsed.items) ||
      parsed.items.length === 0
    ) {
      return null;
    }
    const items: ViewManifestItem[] = [];
    for (const raw of parsed.items) {
      if (
        raw !== null &&
        typeof raw === 'object' &&
        typeof raw.id === 'string' &&
        typeof raw.label === 'string' &&
        typeof raw.url === 'string'
      ) {
        items.push({ id: raw.id, label: raw.label, url: raw.url });
      }
    }
    if (items.length === 0) {
      return null;
    }
    return { default: parsed.default, items };
  } catch {
    return null;
  }
}

function appendRetryParam(url: string, attempt: number): string {
  if (attempt <= 0) {
    return url;
  }
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}retry=${attempt}`;
}

function setBootStatus(text: string): void {
  const el = document.getElementById(BOOT_STATUS_ID);
  if (el !== null) {
    el.textContent = text;
  }
}

function renderRetryControl(onRetry: () => void, attempt: number): void {
  const slot = document.getElementById(RETRY_SLOT_ID);
  if (slot === null) {
    return;
  }
  slot.replaceChildren();
  const btn = document.createElement('button');
  btn.id = RETRY_BUTTON_ID;
  btn.type = 'button';
  btn.textContent = attempt > 0 ? `Retry DSH Adapter (attempt ${attempt + 1})` : 'Retry DSH Adapter';
  btn.addEventListener('click', () => {
    btn.disabled = true;
    onRetry();
  });
  slot.appendChild(btn);
}

function clearRetryControl(): void {
  const slot = document.getElementById(RETRY_SLOT_ID);
  if (slot !== null) {
    slot.replaceChildren();
  }
}

async function bootAdapter(): Promise<void> {
  const manifest = readViewManifest();
  const mountEl = document.getElementById(MOUNT_ELEMENT_ID);
  if (manifest === null || mountEl === null) {
    document.documentElement.dataset.aiappBootPhase = 'load-failed';
    setBootStatus('DSH adapter manifest or mount point missing.');
    window.dispatchEvent(
      new CustomEvent('aiapp:boot-failed', {
        detail: { attempt: 0, error: 'Missing #aiapp-views or #dsh-adapter-mount' },
      }),
    );
    return;
  }

  const targetView =
    manifest.items.find((item) => item.id === manifest.default) ??
    manifest.items.find((item) => item.id === 'adapterBoot') ??
    manifest.items[0];

  if (targetView === undefined) {
    document.documentElement.dataset.aiappBootPhase = 'load-failed';
    setBootStatus('No adapterBoot view declared.');
    window.dispatchEvent(
      new CustomEvent('aiapp:boot-failed', {
        detail: { attempt: 0, error: 'No adapterBoot view declared' },
      }),
    );
    return;
  }

  let attempt = 0;

  const tryLoad = async (): Promise<void> => {
    const currentAttempt = attempt;
    document.documentElement.dataset.aiappBootPhase = 'loading';
    setBootStatus(
      currentAttempt === 0
        ? 'Static shell rendered; loading DSH adapter...'
        : `Retrying DSH adapter load (attempt ${currentAttempt + 1})...`,
    );

    const viewUrl = appendRetryParam(targetView.url, currentAttempt);
    try {
      const mod = (await import(/* @vite-ignore */ viewUrl)) as Partial<AdapterBootModule>;
      if (typeof mod.mount !== 'function') {
        throw new Error('Adapter boot module does not export mount()');
      }
      clearRetryControl();
      await mod.mount({ mountEl, views: manifest.items });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      document.documentElement.dataset.aiappBootPhase = 'load-failed';
      setBootStatus(`DSH adapter failed to load (${message}). Draft preserved.`);
      renderRetryControl(() => {
        attempt += 1;
        void tryLoad();
      }, currentAttempt);
      window.dispatchEvent(
        new CustomEvent('aiapp:boot-failed', {
          detail: { attempt: currentAttempt, error: message, url: viewUrl },
        }),
      );
    }
  };

  await tryLoad();
}

if (document.readyState === 'loading') {
  document.addEventListener(
    'DOMContentLoaded',
    () => {
      void bootAdapter();
    },
    { once: true },
  );
} else {
  void bootAdapter();
}
