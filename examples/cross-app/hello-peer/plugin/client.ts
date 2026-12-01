// Zero-dependency browser client for hello-peer.
// Uses only DOM, fetch, and the Navigation Timing API.

const SERVICE_GREET_ENDPOINT = "/service/greet";
const PAGE_RELEASE_ENTRY = "aiapppage";
const HOST_INTERFACE_ENTRY = "aiapphost";
const PAGE_RELEASE_HEADER = "x-aiapp-page-release";
const HOST_INTERFACE_HEADER = "x-aiapp-host-interface";

interface PageReleaseIdentity {
  releaseId?: string;
  hostInterfaceVersion?: string;
}

interface ProviderGreetPayload {
  message?: unknown;
  providerVersion?: unknown;
  servedByReleaseId?: unknown;
  callerAppId?: unknown;
  callerReleaseId?: unknown;
  userId?: unknown;
  dshKernel?: {
    upstreamTag?: unknown;
    runtimeArtifactSha256?: unknown;
  };
  error?: unknown;
}

let pageRelease: PageReleaseIdentity | null = null;
let pageReleaseCaptured = false;

/** Capture Server-Timing identity once per navigation. */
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

function setText(el: HTMLElement | null, text: string): void {
  if (el !== null) {
    el.textContent = text;
  }
}

function formatHttpError(status: number, bodyText: string): string {
  switch (status) {
    case 401:
      return "Error 401 (Unauthorized): authentication required. No automatic retry.";
    case 403:
      return "Error 403 (Forbidden): caller or user identity mismatch. No automatic retry.";
    case 409:
      return "Error 409 (Conflict): incompatible release — reload this page to continue.";
    case 410:
      return "Error 410 (Gone): release or remote service has been revoked. No automatic retry.";
    default:
      return `Error ${status}: ${bodyText || "service request failed"}.`;
  }
}

async function callProvider(
  button: HTMLButtonElement,
  responseEl: HTMLElement | null,
  releaseEl: HTMLElement | null,
  callerEl: HTMLElement | null,
): Promise<void> {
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
    const res = await fetch(SERVICE_GREET_ENDPOINT, {
      method: "POST",
      credentials: "same-origin",
      headers,
      body: JSON.stringify({ name: "world" }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      setText(responseEl, formatHttpError(res.status, detail));
      return;
    }
    const payload = (await res.json()) as ProviderGreetPayload;
    const message = typeof payload.message === "string" ? payload.message : "";
    const providerVersion =
      typeof payload.providerVersion === "string" ? payload.providerVersion : "";
    const servedByReleaseId =
      typeof payload.servedByReleaseId === "string" ? payload.servedByReleaseId : "";
    const callerAppId = typeof payload.callerAppId === "string" ? payload.callerAppId : "";
    const callerReleaseId =
      typeof payload.callerReleaseId === "string" ? payload.callerReleaseId : "";
    const userId = typeof payload.userId === "string" ? payload.userId : "";
    const kernelTag =
      typeof payload.dshKernel?.upstreamTag === "string" ? payload.dshKernel.upstreamTag : "";
    const kernelSha =
      typeof payload.dshKernel?.runtimeArtifactSha256 === "string"
        ? payload.dshKernel.runtimeArtifactSha256
        : "";
    const kernelSuffix =
      kernelTag.length > 0 && kernelSha.length > 0
        ? `, dshKernel=${kernelTag} (${kernelSha})`
        : "";

    setText(responseEl, `${message} (providerVersion=${providerVersion}${kernelSuffix})`);
    setText(releaseEl, servedByReleaseId);
    setText(
      callerEl,
      `callerAppId=${callerAppId} callerReleaseId=${callerReleaseId} userId=${userId}`,
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    setText(responseEl, `Request failed: ${detail}`);
  } finally {
    button.disabled = false;
  }
}

function activateClient(): void {
  capturePageRelease();
  const button = document.querySelector<HTMLButtonElement>("#call-provider-btn");
  if (button === null) {
    return;
  }
  const responseEl = document.querySelector<HTMLElement>("#provider-response");
  const releaseEl = document.querySelector<HTMLElement>("#provider-release-id");
  const callerEl = document.querySelector<HTMLElement>("#caller-info");
  button.dataset.clientReady = "true";
  button.addEventListener("click", () => {
    void callProvider(button, responseEl, releaseEl, callerEl);
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", activateClient, { once: true });
} else {
  activateClient();
}
