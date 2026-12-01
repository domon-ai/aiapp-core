// Minimal browser client for Public Detail Showcase.
// Activated only on the root page (`/`), never injected into `/detail`.

const GREET_ENDPOINT = '/host/greet';
const READY_LABEL = 'Ping host service (ready)';
const RELOAD_HINT = 'A newer release is active — reload this page to continue.';

const PAGE_RELEASE_ENTRY = 'aiapppage';
const HOST_INTERFACE_ENTRY = 'aiapphost';
const PAGE_RELEASE_HEADER = 'x-aiapp-page-release';
const HOST_INTERFACE_HEADER = 'x-aiapp-host-interface';

interface HostGreetPayload {
  message?: unknown;
  servedAt?: unknown;
  pid?: unknown;
}

interface PageReleaseIdentity {
  releaseId?: string;
  hostInterfaceVersion?: string;
}

let pageRelease: PageReleaseIdentity | null = null;
let pageReleaseCaptured = false;

function capturePageRelease(): void {
  if (pageReleaseCaptured) return;
  pageReleaseCaptured = true;
  const navigation = performance.getEntriesByType('navigation')[0] as
    | (PerformanceNavigationTiming & { serverTiming?: PerformanceServerTiming[] })
    | undefined;
  const entries = navigation?.serverTiming;
  if (!Array.isArray(entries)) return;
  const identity: PageReleaseIdentity = {};
  for (const entry of entries) {
    const desc = typeof entry.description === 'string' ? entry.description : '';
    if (desc.length === 0) continue;
    if (entry.name === PAGE_RELEASE_ENTRY) {
      identity.releaseId = desc;
    } else if (entry.name === HOST_INTERFACE_ENTRY) {
      identity.hostInterfaceVersion = desc;
    }
  }
  if (identity.releaseId !== undefined || identity.hostInterfaceVersion !== undefined) {
    pageRelease = identity;
  }
}

function renderStatus(target: HTMLElement | null, text: string): void {
  if (target !== null) {
    target.textContent = text;
  }
}

async function pingHost(button: HTMLButtonElement, target: HTMLElement | null): Promise<void> {
  button.disabled = true;
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (pageRelease !== null) {
      if (pageRelease.releaseId !== undefined) {
        headers[PAGE_RELEASE_HEADER] = pageRelease.releaseId;
      }
      if (pageRelease.hostInterfaceVersion !== undefined) {
        headers[HOST_INTERFACE_HEADER] = pageRelease.hostInterfaceVersion;
      }
    }
    const res = await fetch(GREET_ENDPOINT, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'visitor' }),
    });
    if (res.status === 409) {
      renderStatus(target, RELOAD_HINT);
      return;
    }
    if (!res.ok) {
      renderStatus(target, `Host call failed with HTTP ${res.status}.`);
      return;
    }
    const payload = (await res.json()) as HostGreetPayload;
    const message = typeof payload.message === 'string' ? payload.message : JSON.stringify(payload);
    const evidence =
      typeof payload.servedAt === 'string'
        ? ` (at ${payload.servedAt}${
            typeof payload.pid === 'number' || typeof payload.pid === 'string'
              ? `, pid ${payload.pid}`
              : ''
          })`
        : '';
    renderStatus(target, `Host says: ${message}${evidence}`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    renderStatus(target, `Host call failed: ${detail}`);
  } finally {
    button.disabled = false;
  }
}

function activate(): void {
  capturePageRelease();
  const button = document.querySelector<HTMLButtonElement>('#pd-host-button');
  if (button === null) return;
  const target = document.querySelector<HTMLElement>('#pd-host-response');
  button.dataset.clientReady = 'true';
  button.textContent = READY_LABEL;
  button.addEventListener('click', () => {
    void pingHost(button, target);
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', activate, { once: true });
} else {
  activate();
}
