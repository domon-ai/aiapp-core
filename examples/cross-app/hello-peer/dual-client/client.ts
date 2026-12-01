// Zero-dependency browser client for dual-mode hello-peer.
// Uses only DOM, fetch, and the Navigation Timing API.

const DEMO_SESSION_ENDPOINT = "/_aiapp/demo-session";
const HOST_GREET_ENDPOINT = "/host/greet";
const SERVICE_GREET_ENDPOINT = "/service/greet";
const PAGE_RELEASE_ENTRY = "aiapppage";
const HOST_INTERFACE_ENTRY = "aiapphost";
const PAGE_RELEASE_HEADER = "x-aiapp-page-release";
const HOST_INTERFACE_HEADER = "x-aiapp-host-interface";

interface PageReleaseIdentity {
  releaseId?: string;
  hostInterfaceVersion?: string;
}

interface GreetPayload {
  message?: unknown;
  providerVersion?: unknown;
  executingAppId?: unknown;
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

interface DemoSessionPayload {
  ok?: unknown;
  userId?: unknown;
  user?: {
    id?: unknown;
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

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function buildIdentityHeaders(includeHostInterface: boolean): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (pageRelease !== null) {
    if (pageRelease.releaseId !== undefined) {
      headers[PAGE_RELEASE_HEADER] = pageRelease.releaseId;
    }
    if (includeHostInterface && pageRelease.hostInterfaceVersion !== undefined) {
      headers[HOST_INTERFACE_HEADER] = pageRelease.hostInterfaceVersion;
    }
  }
  return headers;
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
      return `Error ${status}: ${bodyText || "request failed"}.`;
  }
}

async function loginDemoSession(
  button: HTMLButtonElement,
  statusEl: HTMLElement | null,
): Promise<void> {
  button.disabled = true;
  try {
    const res = await fetch(DEMO_SESSION_ENDPOINT, {
      method: "POST",
      credentials: "same-origin",
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      setText(statusEl, formatHttpError(res.status, detail));
      return;
    }
    const payload = (await res.json().catch(() => ({}))) as DemoSessionPayload;
    const userId = asString(payload.userId) || asString(payload.user?.id);
    setText(statusEl, userId.length > 0 ? `Logged in as ${userId}` : "Logged in");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    setText(statusEl, `Demo login failed: ${detail}`);
  } finally {
    button.disabled = false;
  }
}

async function callAssembledHost(
  button: HTMLButtonElement,
  responseEl: HTMLElement | null,
  execAppEl: HTMLElement | null,
  releaseEl: HTMLElement | null,
  versionEl: HTMLElement | null,
): Promise<void> {
  button.disabled = true;
  try {
    const res = await fetch(HOST_GREET_ENDPOINT, {
      method: "POST",
      credentials: "same-origin",
      headers: buildIdentityHeaders(true),
      body: JSON.stringify({ name: "world" }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      setText(responseEl, formatHttpError(res.status, detail));
      return;
    }
    const payload = (await res.json()) as GreetPayload;
    const message = asString(payload.message);
    const providerVersion = asString(payload.providerVersion);
    const executingAppId = asString(payload.executingAppId);
    const servedByReleaseId = asString(payload.servedByReleaseId);
    const kernelTag = asString(payload.dshKernel?.upstreamTag);
    const kernelSha = asString(payload.dshKernel?.runtimeArtifactSha256);
    const kernelSuffix =
      kernelTag.length > 0 && kernelSha.length > 0
        ? `, dshKernel=${kernelTag} (${kernelSha})`
        : "";

    setText(responseEl, `${message} (providerVersion=${providerVersion}${kernelSuffix})`);
    setText(execAppEl, executingAppId);
    setText(releaseEl, servedByReleaseId);
    setText(versionEl, providerVersion);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    setText(responseEl, `Request failed: ${detail}`);
  } finally {
    button.disabled = false;
  }
}

async function callManagedService(
  button: HTMLButtonElement,
  responseEl: HTMLElement | null,
  execAppEl: HTMLElement | null,
  releaseEl: HTMLElement | null,
  versionEl: HTMLElement | null,
  callerEl: HTMLElement | null,
  reloadHintEl: HTMLElement | null,
): Promise<void> {
  button.disabled = true;
  try {
    const res = await fetch(SERVICE_GREET_ENDPOINT, {
      method: "POST",
      credentials: "same-origin",
      headers: buildIdentityHeaders(false),
      body: JSON.stringify({ name: "world" }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      setText(responseEl, formatHttpError(res.status, detail));
      if (res.status === 409) {
        setText(
          reloadHintEl,
          "409 Conflict: incompatible release — please refresh/reload this page.",
        );
      } else {
        setText(reloadHintEl, "");
      }
      return;
    }
    const payload = (await res.json()) as GreetPayload;
    const message = asString(payload.message);
    const providerVersion = asString(payload.providerVersion);
    const executingAppId = asString(payload.executingAppId);
    const servedByReleaseId = asString(payload.servedByReleaseId);
    const callerAppId = asString(payload.callerAppId);
    const callerReleaseId = asString(payload.callerReleaseId);
    const userId = asString(payload.userId);
    const kernelTag = asString(payload.dshKernel?.upstreamTag);
    const kernelSha = asString(payload.dshKernel?.runtimeArtifactSha256);
    const kernelSuffix =
      kernelTag.length > 0 && kernelSha.length > 0
        ? `, dshKernel=${kernelTag} (${kernelSha})`
        : "";

    setText(responseEl, `${message} (providerVersion=${providerVersion}${kernelSuffix})`);
    setText(execAppEl, executingAppId);
    setText(releaseEl, servedByReleaseId);
    setText(versionEl, providerVersion);
    setText(
      callerEl,
      `callerAppId=${callerAppId} callerReleaseId=${callerReleaseId} userId=${userId}`,
    );
    setText(reloadHintEl, "");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    setText(responseEl, `Request failed: ${detail}`);
  } finally {
    button.disabled = false;
  }
}

function activateClient(): void {
  capturePageRelease();

  const loginBtn = document.querySelector<HTMLButtonElement>("#demo-login-btn");
  const sessionStatusEl = document.querySelector<HTMLElement>("#demo-session-status");
  if (loginBtn !== null) {
    loginBtn.dataset.clientReady = "true";
    loginBtn.addEventListener("click", () => {
      void loginDemoSession(loginBtn, sessionStatusEl);
    });
  }

  const assembledBtn = document.querySelector<HTMLButtonElement>("#call-assembled-btn");
  if (assembledBtn !== null) {
    const responseEl = document.querySelector<HTMLElement>("#assembled-response");
    const execAppEl = document.querySelector<HTMLElement>("#assembled-exec-app");
    const releaseEl = document.querySelector<HTMLElement>("#assembled-release-id");
    const versionEl = document.querySelector<HTMLElement>("#assembled-version");
    assembledBtn.dataset.clientReady = "true";
    assembledBtn.addEventListener("click", () => {
      void callAssembledHost(assembledBtn, responseEl, execAppEl, releaseEl, versionEl);
    });
  }

  const managedBtn = document.querySelector<HTMLButtonElement>("#call-managed-btn");
  if (managedBtn !== null) {
    const responseEl = document.querySelector<HTMLElement>("#managed-response");
    const execAppEl = document.querySelector<HTMLElement>("#managed-exec-app");
    const releaseEl = document.querySelector<HTMLElement>("#managed-release-id");
    const versionEl = document.querySelector<HTMLElement>("#managed-version");
    const callerEl = document.querySelector<HTMLElement>("#managed-caller-info");
    const reloadHintEl = document.querySelector<HTMLElement>("#managed-reload-hint");
    managedBtn.dataset.clientReady = "true";
    managedBtn.addEventListener("click", () => {
      void callManagedService(
        managedBtn,
        responseEl,
        execAppEl,
        releaseEl,
        versionEl,
        callerEl,
        reloadHintEl,
      );
    });
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", activateClient, { once: true });
} else {
  activateClient();
}
