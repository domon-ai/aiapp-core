const PAGE_RELEASE_ENTRY = 'aiapppage';
const HOST_INTERFACE_ENTRY = 'aiapphost';
const PAGE_RELEASE_HEADER = 'x-aiapp-page-release';
const HOST_INTERFACE_HEADER = 'x-aiapp-host-interface';

export interface ServerTimingIdentity {
  releaseId?: string;
  hostInterfaceVersion?: string;
}

export interface DraftSnapshot {
  value: string;
  hadFocus: boolean;
  selectionStart: number | null;
  selectionEnd: number | null;
  selectionDirection: 'forward' | 'backward' | 'none' | null;
}

export interface HostAnalyzeResult {
  ok: boolean;
  status: number;
  data?: unknown;
  error?: string;
}

let cachedIdentity: ServerTimingIdentity | null = null;
let identityCaptured = false;

/**
 * Extracts `aiapppage` and `aiapphost` from `PerformanceNavigationTiming.serverTiming`
 * so host requests carry the page release and host interface headers.
 */
export function captureServerTimingIdentity(): ServerTimingIdentity {
  if (identityCaptured) {
    return cachedIdentity ?? {};
  }
  identityCaptured = true;

  if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') {
    return {};
  }

  const navEntries = performance.getEntriesByType('navigation');
  const navigation = navEntries[0] as
    | (PerformanceNavigationTiming & { serverTiming?: PerformanceServerTiming[] })
    | undefined;
  const entries = navigation?.serverTiming;
  if (!Array.isArray(entries)) {
    return {};
  }

  const identity: ServerTimingIdentity = {};
  for (const entry of entries) {
    const desc = typeof entry.description === 'string' ? entry.description : '';
    if (desc.length === 0) {
      continue;
    }
    if (entry.name === PAGE_RELEASE_ENTRY) {
      identity.releaseId = desc;
    } else if (entry.name === HOST_INTERFACE_ENTRY) {
      identity.hostInterfaceVersion = desc;
    }
  }

  if (identity.releaseId !== undefined || identity.hostInterfaceVersion !== undefined) {
    cachedIdentity = identity;
  }
  return cachedIdentity ?? {};
}

/**
 * Captures the current value, focus state, and selection range of `#draft-input`
 * inside the static shell before React replaces it.
 */
export function snapshotStaticDraft(): DraftSnapshot | null {
  const el = document.getElementById('draft-input') as
    | HTMLTextAreaElement
    | HTMLInputElement
    | null;
  if (el === null) {
    return null;
  }
  return {
    value: el.value,
    hadFocus: document.activeElement === el,
    selectionStart: el.selectionStart,
    selectionEnd: el.selectionEnd,
    selectionDirection: el.selectionDirection,
  };
}

/**
 * Restores the captured draft text, focus, and selection range onto the React
 * textarea element after `#static-shell` is removed.
 */
export function restoreDraftAndFocus(
  targetEl: HTMLTextAreaElement | HTMLInputElement,
  snapshot: DraftSnapshot | null,
): void {
  if (snapshot === null) {
    return;
  }
  targetEl.value = snapshot.value;
  if (snapshot.hadFocus) {
    targetEl.focus({ preventScroll: true });
    if (snapshot.selectionStart !== null && snapshot.selectionEnd !== null) {
      targetEl.setSelectionRange(
        snapshot.selectionStart,
        snapshot.selectionEnd,
        snapshot.selectionDirection ?? undefined,
      );
    }
  }
}

/**
 * Invokes `POST /host/analyzeDraft` with real `fetch` and server-timing identity
 * headers. Never fabricates or caches host responses.
 */
export async function callHostAnalyzeDraft(text: string): Promise<HostAnalyzeResult> {
  const identity = captureServerTimingIdentity();
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (identity.releaseId !== undefined) {
    headers[PAGE_RELEASE_HEADER] = identity.releaseId;
  }
  if (identity.hostInterfaceVersion !== undefined) {
    headers[HOST_INTERFACE_HEADER] = identity.hostInterfaceVersion;
  }

  const res = await fetch('/host/analyzeDraft', {
    method: 'POST',
    headers,
    body: JSON.stringify({ text }),
  });

  let data: unknown;
  try {
    data = await res.json();
  } catch {
    data = undefined;
  }

  if (!res.ok) {
    const message =
      res.status === 409
        ? 'A newer version is available — reload this page to continue.'
        : `Host request failed with HTTP ${res.status}.`;
    return { ok: false, status: res.status, data, error: message };
  }

  return { ok: true, status: res.status, data };
}
