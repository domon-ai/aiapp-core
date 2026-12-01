// Multi-view browser host client. Zero external dependencies: only DOM, fetch,
// dynamic ESM import(), and the Navigation Timing API.

const VIEWS_SCRIPT_ID = "aiapp-views";
const PAGE_RELEASE_ENTRY = "aiapppage";
const HOST_INTERFACE_ENTRY = "aiapphost";
const PAGE_RELEASE_HEADER = "x-aiapp-page-release";
const HOST_INTERFACE_HEADER = "x-aiapp-host-interface";
const RELOAD_HINT = "A newer version is available — reload this page to continue.";

interface ViewManifestItem {
  id: string;
  label: string;
  url: string;
}

interface ViewManifest {
  default: string;
  items: ViewManifestItem[];
}

interface PageReleaseIdentity {
  releaseId?: string;
  hostInterfaceVersion?: string;
}

interface GreetResponsePayload {
  message?: unknown;
  servedAt?: unknown;
  pid?: unknown;
}

export interface HostCallResult {
  ok: boolean;
  status: number;
  text: string;
  data?: unknown;
}

export interface ViewContext {
  readonly viewId: string;
  readonly container: HTMLElement;
  getDraft(): string;
  setDraft(value: string): void;
  subscribe(event: string, listener: (payload?: unknown) => void): () => void;
  emit(event: string, payload?: unknown): void;
  registerShortcut(combo: string, handler: (event: KeyboardEvent) => void): () => void;
  onCleanup(cleanup: () => void): void;
  callHost(service: string, input?: unknown): Promise<HostCallResult>;
}

interface ViewModule {
  mount(ctx: ViewContext): void | (() => void) | Promise<void | (() => void)>;
}

let pageRelease: PageReleaseIdentity | null = null;
let pageReleaseCaptured = false;

function capturePageRelease(): void {
  if (pageReleaseCaptured) {
    return;
  }
  pageReleaseCaptured = true;
  const navigation = performance.getEntriesByType("navigation")[0] as
    | (PerformanceNavigationTiming & { serverTiming?: PerformanceServerTiming[] })
    | undefined;
  const entries = navigation?.serverTiming;
  if (!Array.isArray(entries)) {
    return;
  }
  const identity: PageReleaseIdentity = {};
  for (const entry of entries) {
    const desc = typeof entry.description === "string" ? entry.description : "";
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
    pageRelease = identity;
  }
}

async function callHost(service: string, input: unknown = {}): Promise<HostCallResult> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (pageRelease !== null) {
    if (pageRelease.releaseId !== undefined) {
      headers[PAGE_RELEASE_HEADER] = pageRelease.releaseId;
    }
    if (pageRelease.hostInterfaceVersion !== undefined) {
      headers[HOST_INTERFACE_HEADER] = pageRelease.hostInterfaceVersion;
    }
  }
  try {
    const res = await fetch(`/host/${encodeURIComponent(service)}`, {
      method: "POST",
      headers,
      body: JSON.stringify(input),
    });
    if (res.status === 409) {
      return { ok: false, status: 409, text: RELOAD_HINT };
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        text: `Host request failed with HTTP ${res.status}. Please try again.`,
      };
    }
    const payload = (await res.json()) as GreetResponsePayload;
    const message =
      typeof payload.message === "string" ? payload.message : JSON.stringify(payload);
    const evidence =
      typeof payload.servedAt === "string"
        ? ` (at ${payload.servedAt}${
            typeof payload.pid === "number" || typeof payload.pid === "string"
              ? `, pid ${payload.pid}`
              : ""
          })`
        : "";
    return {
      ok: true,
      status: res.status,
      text: `Host says: ${message}${evidence}`,
      data: payload,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      status: 0,
      text: `Host request failed: ${detail}. Please try again.`,
    };
  }
}

function readViewManifest(): ViewManifest | null {
  const el = document.getElementById(VIEWS_SCRIPT_ID);
  if (el === null || typeof el.textContent !== "string") {
    return null;
  }
  try {
    const parsed = JSON.parse(el.textContent) as Partial<ViewManifest>;
    if (
      typeof parsed.default !== "string" ||
      !Array.isArray(parsed.items) ||
      parsed.items.length === 0
    ) {
      return null;
    }
    const items: ViewManifestItem[] = [];
    for (const raw of parsed.items) {
      if (
        raw !== null &&
        typeof raw === "object" &&
        typeof raw.id === "string" &&
        typeof raw.label === "string" &&
        typeof raw.url === "string"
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

function normalizeShortcut(combo: string): string {
  const parts = combo
    .split("+")
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p.length > 0);
  const modifiers: string[] = [];
  let key = "";
  for (const part of parts) {
    if (part === "ctrl" || part === "control") {
      modifiers.push("ctrl");
    } else if (part === "alt" || part === "option") {
      modifiers.push("alt");
    } else if (part === "shift") {
      modifiers.push("shift");
    } else if (part === "meta" || part === "cmd" || part === "command") {
      modifiers.push("meta");
    } else {
      key = part;
    }
  }
  modifiers.sort();
  return [...modifiers, key].join("+");
}

function eventToShortcut(event: KeyboardEvent): string {
  const modifiers: string[] = [];
  if (event.altKey) modifiers.push("alt");
  if (event.ctrlKey) modifiers.push("ctrl");
  if (event.metaKey) modifiers.push("meta");
  if (event.shiftKey) modifiers.push("shift");
  modifiers.sort();
  const key = event.key.toLowerCase();
  return [...modifiers, key].join("+");
}

function runCleanups(cleanups: Array<() => void>): void {
  for (let i = cleanups.length - 1; i >= 0; i -= 1) {
    const fn = cleanups[i];
    if (fn !== undefined) {
      try {
        fn();
      } catch {
        // Ensure every registered cleanup runs even if one throws.
      }
    }
  }
  cleanups.length = 0;
}

function activateViewHost(): void {
  capturePageRelease();
  const manifest = readViewManifest();
  if (manifest === null) {
    return;
  }

  const main = document.querySelector("main") ?? document.body;
  // Remove static placeholder controls so mounted views own #hello-button / #hello-response.
  main.querySelector("#hello-button")?.remove();
  main.querySelector("#hello-response")?.remove();

  const switcher = document.createElement("nav");
  switcher.id = "aiapp-view-switcher";
  switcher.setAttribute("aria-label", "View switcher");
  switcher.style.display = "flex";
  switcher.style.flexWrap = "wrap";
  switcher.style.gap = "0.5rem";
  switcher.style.margin = "1rem 0";

  const itemById = new Map<string, ViewManifestItem>();
  const buttonsById = new Map<string, HTMLButtonElement>();
  for (const item of manifest.items) {
    itemById.set(item.id, item);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.dataset.viewId = item.id;
    btn.textContent = item.label;
    btn.addEventListener("click", () => {
      void switchTo(item.id);
    });
    switcher.appendChild(btn);
    buttonsById.set(item.id, btn);
  }

  const emitButton = document.createElement("button");
  emitButton.id = "aiapp-emit-event";
  emitButton.type = "button";
  emitButton.textContent = "Emit ping";
  emitButton.style.marginLeft = "auto";
  switcher.appendChild(emitButton);

  const errorBox = document.createElement("p");
  errorBox.id = "aiapp-view-error";
  errorBox.setAttribute("role", "alert");
  errorBox.hidden = true;
  errorBox.style.color = "#b91c1c";
  errorBox.style.margin = "0.5rem 0";

  const root = document.createElement("section");
  root.id = "aiapp-view-root";

  main.appendChild(switcher);
  main.appendChild(errorBox);
  main.appendChild(root);

  let draft = "";
  let activeViewId: string | null = null;
  let activeCleanups: Array<() => void> = [];
  let switchQueue: Promise<boolean> = Promise.resolve(true);

  const eventListeners = new Map<string, Set<(payload?: unknown) => void>>();
  const shortcutHandlers = new Map<string, Set<(event: KeyboardEvent) => void>>();

  function emit(event: string, payload?: unknown): void {
    const listeners = eventListeners.get(event);
    if (listeners === undefined) {
      return;
    }
    for (const listener of [...listeners]) {
      listener(payload);
    }
  }

  emitButton.addEventListener("click", () => {
    emit("ping", { at: Date.now() });
  });

  window.addEventListener("keydown", (event: KeyboardEvent) => {
    const combo = eventToShortcut(event);
    const handlers = shortcutHandlers.get(combo);
    if (handlers === undefined || handlers.size === 0) {
      return;
    }
    event.preventDefault();
    for (const handler of [...handlers]) {
      handler(event);
    }
  });

  function showError(message: string): void {
    errorBox.textContent = message;
    errorBox.hidden = false;
  }

  function clearError(): void {
    errorBox.textContent = "";
    errorBox.hidden = true;
  }

  function updateSwitcherState(nextActiveId: string): void {
    for (const [id, btn] of buttonsById) {
      const isActive = id === nextActiveId;
      btn.setAttribute("aria-pressed", String(isActive));
      if (isActive) {
        btn.dataset.active = "true";
      } else {
        delete btn.dataset.active;
      }
    }
  }

  async function performSwitch(viewId: string): Promise<boolean> {
    const item = itemById.get(viewId);
    if (item === undefined) {
      showError(`Unknown view: ${viewId}`);
      return false;
    }

    const tempContainer = document.createElement("div");
    const mountCleanups: Array<() => void> = [];
    let disposed = false;

    const ctx: ViewContext = {
      viewId: item.id,
      container: tempContainer,
      getDraft: () => draft,
      setDraft: (value: string) => {
        draft = value;
      },
      subscribe: (event: string, listener: (payload?: unknown) => void) => {
        if (disposed) {
          return () => {};
        }
        let set = eventListeners.get(event);
        if (set === undefined) {
          set = new Set();
          eventListeners.set(event, set);
        }
        set.add(listener);
        let removed = false;
        const unsubscribe = () => {
          if (removed) return;
          removed = true;
          set?.delete(listener);
        };
        mountCleanups.push(unsubscribe);
        return unsubscribe;
      },
      emit,
      registerShortcut: (combo: string, handler: (event: KeyboardEvent) => void) => {
        if (disposed) {
          return () => {};
        }
        const normalized = normalizeShortcut(combo);
        let set = shortcutHandlers.get(normalized);
        if (set === undefined) {
          set = new Set();
          shortcutHandlers.set(normalized, set);
        }
        set.add(handler);
        let removed = false;
        const unregister = () => {
          if (removed) return;
          removed = true;
          set?.delete(handler);
        };
        mountCleanups.push(unregister);
        return unregister;
      },
      onCleanup: (cleanup: () => void) => {
        if (!disposed) {
          mountCleanups.push(cleanup);
        }
      },
      callHost,
    };

    try {
      const mod = (await import(item.url)) as Partial<ViewModule>;
      if (typeof mod.mount !== "function") {
        throw new Error(`View "${item.id}" does not export mount(ctx)`);
      }
      const maybeCleanup = await mod.mount(ctx);
      if (typeof maybeCleanup === "function") {
        mountCleanups.push(maybeCleanup);
      }
    } catch (error) {
      disposed = true;
      runCleanups(mountCleanups);
      const message = error instanceof Error ? error.message : String(error);
      showError(`Failed to load view "${item.id}": ${message}`);
      return false;
    }

    // Commit phase: tear down previous view and swap in the new DOM atomically.
    runCleanups(activeCleanups);
    clearError();
    root.replaceChildren(...tempContainer.childNodes);
    root.dataset.activeView = item.id;
    activeViewId = item.id;
    activeCleanups = mountCleanups;
    updateSwitcherState(item.id);
    return true;
  }

  function switchTo(viewId: string): Promise<boolean> {
    const next = switchQueue.then(() => performSwitch(viewId));
    switchQueue = next.catch(() => false);
    return next;
  }

  // Expose minimal inspection helper for diagnostics if needed.
  (window as unknown as Record<string, unknown>).__aiappViewHost = {
    getActiveView: () => activeViewId,
    switchTo,
  };

  void switchTo(manifest.default);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", activateViewHost, { once: true });
} else {
  activateViewHost();
}
