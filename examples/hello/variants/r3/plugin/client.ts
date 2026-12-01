// Browser contribution of the hello plugin, built against host interface
// version 2. Zero dependencies: only DOM, fetch and the Navigation Timing API.
//
// Difference from the interface-1 client: the greet payload's `greeting`
// field is rendered (v1's `message` no longer exists). The release-identity
// capture and the 409 reload hint behave exactly as in v1.

const GREET_ENDPOINT = "/host/greet";
const READY_LABEL = "Say hello (ready)";
const RESPONSE_PREFIX = "Host says: ";
const RELOAD_HINT = "A newer version is available — reload this page to continue.";

// Server-Timing entry names the kernel attaches to the page response
// (aiapppage: releaseId of THIS page; aiapphost: host interface version).
const PAGE_RELEASE_ENTRY = "aiapppage";
const HOST_INTERFACE_ENTRY = "aiapphost";
// Request headers echoed back to the host endpoint on every call, so the
// runtime can detect a stale page talking to a newer host and answer 409.
const PAGE_RELEASE_HEADER = "x-aiapp-page-release";
const HOST_INTERFACE_HEADER = "x-aiapp-host-interface";

interface GreetResponsePayload {
  greeting?: unknown;
  servedAt?: unknown;
  pid?: unknown;
}

/**
 * Release identity of the page that is running, as declared by the response
 * that delivered it. Populated exactly once (see capturePageRelease) and then
 * treated as constants: the values describe the current navigation, so they
 * must never be re-queried later — a re-read could observe a different
 * release after a server-side refresh and defeat the staleness check.
 */
interface PageReleaseIdentity {
  /** desc of the "aiapppage" Server-Timing entry (releaseId), if present. */
  releaseId?: string;
  /** desc of the "aiapphost" Server-Timing entry (interface version), if present. */
  hostInterfaceVersion?: string;
}

let pageRelease: PageReleaseIdentity | null = null;
let pageReleaseCaptured = false;

/**
 * Capture the release identity of the current navigation from its
 * Server-Timing header, exactly once, at client activation (right after
 * DOMContentLoaded). When the header or the entries are unreadable the
 * identity stays null and the host call simply goes out without the two
 * release headers — every other behavior is unchanged.
 */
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

function renderResponse(target: HTMLElement | null, text: string): void {
  if (target !== null) {
    target.textContent = text;
  }
}

async function greet(button: HTMLButtonElement, response: HTMLElement | null): Promise<void> {
  button.disabled = true;
  try {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (pageRelease !== null) {
      if (pageRelease.releaseId !== undefined) {
        headers[PAGE_RELEASE_HEADER] = pageRelease.releaseId;
      }
      if (pageRelease.hostInterfaceVersion !== undefined) {
        headers[HOST_INTERFACE_HEADER] = pageRelease.hostInterfaceVersion;
      }
    }
    const res = await fetch(GREET_ENDPOINT, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "world" }),
    });
    if (res.status === 409) {
      // Stale page (this page release no longer matches the running host
      // interface). Show the manual reload hint only: no automatic retry and
      // no automatic reload — the visitor stays in control. The button is
      // re-enabled by the finally block below, so a retry remains possible.
      renderResponse(response, RELOAD_HINT);
      return;
    }
    if (!res.ok) {
      renderResponse(response, `Host request failed with HTTP ${res.status}. Please try again.`);
      return;
    }
    const payload = (await res.json()) as GreetResponsePayload;
    const greeting =
      typeof payload.greeting === "string" ? payload.greeting : JSON.stringify(payload);
    // Observable host-execution evidence: render servedAt and pid (when present)
    // alongside the greeting so the page itself shows which runtime served it
    // (e.g. pid "workerd" under a real Worker runtime).
    const evidence =
      typeof payload.servedAt === "string"
        ? ` (at ${payload.servedAt}${
            typeof payload.pid === "number" || typeof payload.pid === "string" ? `, pid ${payload.pid}` : ""
          })`
        : "";
    renderResponse(response, `${RESPONSE_PREFIX}${greeting}${evidence}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    renderResponse(response, `Host request failed: ${detail}. Please try again.`);
  } finally {
    button.disabled = false;
  }
}

function activateClient(): void {
  capturePageRelease();
  const button = document.querySelector<HTMLButtonElement>("#hello-button");
  if (button === null) {
    return;
  }
  const response = document.querySelector<HTMLElement>("#hello-response");
  button.dataset.clientReady = "true";
  button.textContent = READY_LABEL;
  button.addEventListener("click", () => {
    void greet(button, response);
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", activateClient, { once: true });
} else {
  activateClient();
}
