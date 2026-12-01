export interface PageReleaseIdentity {
  releaseId?: string;
  hostInterfaceVersion?: string;
}

export interface DraftSnapshot {
  value: string;
  hadFocus: boolean;
  selectionStart: number | null;
  selectionEnd: number | null;
  selectionDirection: 'forward' | 'backward' | 'none';
}

export interface HostAnalyzeResult {
  ok: boolean;
  status: number;
  data?: unknown;
  error?: string;
}

const PAGE_RELEASE_ENTRY = 'aiapppage';
const HOST_INTERFACE_ENTRY = 'aiapphost';
const PAGE_RELEASE_HEADER = 'x-aiapp-page-release';
const HOST_INTERFACE_HEADER = 'x-aiapp-host-interface';

/**
 * Read page release and host interface identity from Navigation Timing Server-Timing entries.
 */
export function captureServerTimingIdentity(): PageReleaseIdentity {
  if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') {
    return {};
  }
  const navigation = performance.getEntriesByType('navigation')[0] as
    | (PerformanceNavigationTiming & { serverTiming?: PerformanceServerTiming[] })
    | undefined;
  const entries = navigation?.serverTiming;
  if (!Array.isArray(entries)) {
    return {};
  }
  const identity: PageReleaseIdentity = {};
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
  return identity;
}

/**
 * Capture the static shell's `#draft-input` value, focus state, and selection range.
 */
export function snapshotStaticDraft(inputId = 'draft-input'): DraftSnapshot {
  const el = document.getElementById(inputId);
  if (!(el instanceof HTMLTextAreaElement)) {
    return {
      value: '',
      hadFocus: false,
      selectionStart: null,
      selectionEnd: null,
      selectionDirection: 'none',
    };
  }
  const dir = el.selectionDirection;
  const selectionDirection: DraftSnapshot['selectionDirection'] =
    dir === 'forward' || dir === 'backward' ? dir : 'none';
  return {
    value: el.value,
    hadFocus: document.activeElement === el,
    selectionStart: el.selectionStart,
    selectionEnd: el.selectionEnd,
    selectionDirection,
  };
}

/**
 * Restore the captured draft value, focus, and selection range onto the React textarea.
 */
export function restoreDraftAndFocus(
  target: HTMLTextAreaElement | null,
  snapshot: DraftSnapshot,
): void {
  if (target === null) {
    return;
  }
  if (target.value !== snapshot.value) {
    target.value = snapshot.value;
  }
  if (snapshot.hadFocus) {
    target.focus({ preventScroll: true });
    if (snapshot.selectionStart !== null && snapshot.selectionEnd !== null) {
      target.setSelectionRange(
        snapshot.selectionStart,
        snapshot.selectionEnd,
        snapshot.selectionDirection,
      );
    }
  }
}

/**
 * Invoke the real DSH host `analyzeDraft` service over `POST /host/analyzeDraft`.
 */
export async function callHostAnalyzeDraft(draft: string): Promise<HostAnalyzeResult> {
  const identity = captureServerTimingIdentity();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (identity.releaseId !== undefined) {
    headers[PAGE_RELEASE_HEADER] = identity.releaseId;
  }
  if (identity.hostInterfaceVersion !== undefined) {
    headers[HOST_INTERFACE_HEADER] = identity.hostInterfaceVersion;
  }

  try {
    const res = await fetch('/host/analyzeDraft', {
      method: 'POST',
      headers,
      body: JSON.stringify({ draft }),
    });
    const text = await res.text();
    let data: unknown;
    try {
      data = text.length > 0 ? JSON.parse(text) : undefined;
    } catch {
      data = text;
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data,
        error: `Host returned HTTP ${res.status}`,
      };
    }
    return {
      ok: true,
      status: res.status,
      data,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
