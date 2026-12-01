const GROUP_ID = "text-format-pack";

const PAGE_RELEASE_ENTRY = "aiapppage";
const HOST_INTERFACE_ENTRY = "aiapphost";
const PAGE_RELEASE_HEADER = "x-aiapp-page-release";
const HOST_INTERFACE_HEADER = "x-aiapp-host-interface";

interface PageReleaseIdentity {
  releaseId?: string;
  hostInterfaceVersion?: string;
}

interface HostResponsePayload {
  ok?: unknown;
  persisted?: unknown;
  enabled?: unknown;
  revision?: unknown;
  userId?: unknown;
  code?: unknown;
  error?: unknown;
  [key: string]: unknown;
}

interface HostCallResult {
  httpOk: boolean;
  status: number;
  payload: HostResponsePayload;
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

function renderOutput(target: HTMLElement | null, value: unknown): void {
  if (target !== null) {
    target.textContent = JSON.stringify(value, null, 2);
  }
}

function renderStatus(target: HTMLElement | null, text: string): void {
  if (target !== null) {
    target.textContent = text;
  }
}

async function callHost(service: string, body: Record<string, unknown>): Promise<HostCallResult> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (pageRelease !== null) {
    if (pageRelease.releaseId !== undefined) {
      headers[PAGE_RELEASE_HEADER] = pageRelease.releaseId;
    }
    if (pageRelease.hostInterfaceVersion !== undefined) {
      headers[HOST_INTERFACE_HEADER] = pageRelease.hostInterfaceVersion;
    }
  }

  const res = await fetch(`/host/${service}`, {
    method: "POST",
    credentials: "same-origin",
    headers,
    body: JSON.stringify(body),
  });

  let payload: HostResponsePayload;
  try {
    const parsed: unknown = await res.json();
    payload =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as HostResponsePayload)
        : { ok: false, error: "invalid_json_response", raw: parsed };
  } catch {
    payload = { ok: false, code: `http_${res.status}`, error: `HTTP ${res.status}` };
  }

  return { httpOk: res.ok, status: res.status, payload };
}

function formatErrorDetail(result: HostCallResult): string {
  const code = typeof result.payload.code === "string" ? result.payload.code : "";
  const error = typeof result.payload.error === "string" ? result.payload.error : "";
  if (code.length > 0 && error.length > 0) {
    return `${code}: ${error}`;
  }
  if (code.length > 0) {
    return code;
  }
  if (error.length > 0) {
    return error;
  }
  return `HTTP ${result.status}`;
}

function updateGroupStatusFromRead(
  statusEl: HTMLElement | null,
  result: HostCallResult,
): void {
  if (!result.httpOk || result.payload.ok !== true || typeof result.payload.enabled !== "boolean") {
    renderStatus(statusEl, `读取失败: ${formatErrorDetail(result)}`);
    return;
  }
  const stateLabel = result.payload.enabled ? "已启用 (enabled: true)" : "已禁用 (enabled: false)";
  const rev = typeof result.payload.revision === "number" ? `, rev=${result.payload.revision}` : "";
  const persisted = result.payload.persisted === true ? "persisted" : "default";
  renderStatus(statusEl, `${stateLabel} [${persisted}${rev}]`);
}

function updateGroupStatusFromWrite(
  statusEl: HTMLElement | null,
  result: HostCallResult,
): void {
  if (
    !result.httpOk ||
    result.payload.ok !== true ||
    result.payload.persisted !== true ||
    typeof result.payload.enabled !== "boolean"
  ) {
    renderStatus(statusEl, `保存失败 (未持久化): ${formatErrorDetail(result)}`);
    return;
  }
  const stateLabel = result.payload.enabled
    ? "已启用并持久化 (enabled: true, persisted: true)"
    : "已禁用并持久化 (enabled: false, persisted: true)";
  const rev = typeof result.payload.revision === "number" ? ` [rev=${result.payload.revision}]` : "";
  renderStatus(statusEl, `${stateLabel}${rev}`);
}

async function runWithButton(
  button: HTMLButtonElement,
  outputEl: HTMLElement | null,
  action: () => Promise<HostCallResult>,
  onResult?: (result: HostCallResult) => void,
): Promise<void> {
  button.disabled = true;
  try {
    const result = await action();
    renderOutput(outputEl, result.payload);
    if (onResult !== undefined) {
      onResult(result);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const fallback: HostCallResult = {
      httpOk: false,
      status: 0,
      payload: { ok: false, persisted: false, code: "network_error", error: detail },
    };
    renderOutput(outputEl, fallback.payload);
    if (onResult !== undefined) {
      onResult(fallback);
    }
  } finally {
    button.disabled = false;
  }
}

function activateClient(): void {
  capturePageRelease();

  const statusEl = document.querySelector<HTMLElement>('[data-testid="group-status"]');
  const textInput = document.querySelector<HTMLTextAreaElement>('[data-testid="text-input"]');
  const outputEl = document.querySelector<HTMLElement>('[data-testid="action-output"]');

  const refreshBtn = document.querySelector<HTMLButtonElement>('[data-testid="refresh-selection"]');
  const disableBtn = document.querySelector<HTMLButtonElement>('[data-testid="toggle-disable"]');
  const enableBtn = document.querySelector<HTMLButtonElement>('[data-testid="toggle-enable"]');
  const formatPackBtn = document.querySelector<HTMLButtonElement>('[data-testid="run-format-pack"]');
  const normalizeBtn = document.querySelector<HTMLButtonElement>('[data-testid="run-normalize-only"]');
  const countBtn = document.querySelector<HTMLButtonElement>('[data-testid="run-count-text"]');

  const readText = (): string => textInput?.value ?? "";

  if (refreshBtn !== null) {
    refreshBtn.addEventListener("click", () => {
      void runWithButton(
        refreshBtn,
        outputEl,
        () => callHost("getSelection", { groupId: GROUP_ID }),
        (res) => updateGroupStatusFromRead(statusEl, res),
      );
    });
  }

  if (disableBtn !== null) {
    disableBtn.addEventListener("click", () => {
      void runWithButton(
        disableBtn,
        outputEl,
        () => callHost("setGroupEnabled", { groupId: GROUP_ID, enabled: false }),
        (res) => updateGroupStatusFromWrite(statusEl, res),
      );
    });
  }

  if (enableBtn !== null) {
    enableBtn.addEventListener("click", () => {
      void runWithButton(
        enableBtn,
        outputEl,
        () => callHost("setGroupEnabled", { groupId: GROUP_ID, enabled: true }),
        (res) => updateGroupStatusFromWrite(statusEl, res),
      );
    });
  }

  if (formatPackBtn !== null) {
    formatPackBtn.addEventListener("click", () => {
      void runWithButton(formatPackBtn, outputEl, () =>
        callHost("runFormatPack", { text: readText() }),
      );
    });
  }

  if (normalizeBtn !== null) {
    normalizeBtn.addEventListener("click", () => {
      void runWithButton(normalizeBtn, outputEl, () =>
        callHost("normalizeOnly", { text: readText() }),
      );
    });
  }

  if (countBtn !== null) {
    countBtn.addEventListener("click", () => {
      void runWithButton(countBtn, outputEl, () =>
        callHost("countText", { text: readText() }),
      );
    });
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", activateClient, { once: true });
} else {
  activateClient();
}
