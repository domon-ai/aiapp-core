// tauri-desktop/frontend-src/app.ts
var UNKNOWN_HANDLE = "aiapp-file-ref://00000000-0000-0000-0000-000000000000";
var UNAUTH_PATH = "/etc/hostname";
var activeServices = null;
var lastHandle = null;
var busy = false;
function getInvoke() {
  const tauriGlobal = globalThis.__TAURI__;
  const fn = tauriGlobal?.core?.invoke;
  if (typeof fn !== "function") {
    throw new Error("__TAURI__.core.invoke is unavailable");
  }
  return fn;
}
async function invoke(cmd, args = {}) {
  return await getInvoke()(cmd, args);
}
function extractErrorCode(err) {
  if (err && typeof err === "object") {
    const rec = err;
    if (typeof rec.code === "string" && rec.code.length > 0) {
      return rec.code;
    }
    if (typeof rec.message === "string" && rec.message.length > 0) {
      return rec.message;
    }
  }
  return String(err);
}
async function sha256HexPrefix16(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < 8; i += 1) {
    hex += view[i].toString(16).padStart(2, "0");
  }
  return hex;
}
function renderStatus(statusSummary, details) {
  const summaryEl = document.getElementById("status-summary");
  const detailsEl = document.getElementById("details-output");
  if (summaryEl) {
    summaryEl.textContent = statusSummary;
  }
  if (detailsEl) {
    detailsEl.textContent = JSON.stringify(details, null, 2);
  }
  document.title = `aiapp-core Tauri Desktop | ${statusSummary}`;
}
async function updateStatus(statusSummary, details) {
  renderStatus(statusSummary, details);
  await invoke("update_window_status_title", { statusSummary });
}
function ensureServices() {
  if (!activeServices) {
    throw new Error("DSH plugin services are not mounted");
  }
  return activeServices;
}
async function runExclusive(action) {
  if (busy) {
    return;
  }
  busy = true;
  try {
    await action();
  } catch (err) {
    const code = extractErrorCode(err);
    await updateStatus(`error=${code.slice(0, 64)}`, { ok: false, errorCode: code });
  } finally {
    busy = false;
  }
}
async function handlePing() {
  await runExclusive(async () => {
    const services = ensureServices();
    const ping = await services.ping();
    await updateStatus(`ping=ok|ver=${ping.version}`, { ping });
  });
}
async function handleSelectAndRead() {
  await runExclusive(async () => {
    const services = ensureServices();
    const sel = await invoke("select_scoped_file");
    if (!sel || sel.status === "cancelled") {
      await updateStatus("select=cancelled|bytes=0", {
        status: "cancelled",
        platform: sel?.platform ?? "unknown"
      });
      return;
    }
    if (!sel.handle) {
      throw new Error("select_scoped_file returned selected without handle");
    }
    lastHandle = sel.handle;
    const res = await services.readSelectedFile({ fileRef: sel.handle });
    const sha256Prefix = await sha256HexPrefix16(res.content);
    await updateStatus(`select=ok|utf8Bytes=${res.utf8Bytes}|sha256=${sha256Prefix}`, {
      status: "selected",
      platform: sel.platform,
      displayName: sel.displayName ?? null,
      version: res.version,
      utf8Bytes: res.utf8Bytes,
      charLength: res.charLength,
      sha256Prefix16: sha256Prefix
    });
  });
}
async function handleRelease() {
  await runExclusive(async () => {
    const services = ensureServices();
    if (!lastHandle) {
      await updateStatus("release=err|reread=no_handle", { ok: false, reason: "no_handle" });
      return;
    }
    const targetHandle = lastHandle;
    await invoke("release_scoped_file", { fileRef: targetHandle });
    let rereadCode = "unexpected_success";
    try {
      await services.readSelectedFile({ fileRef: targetHandle });
    } catch (err) {
      const code = extractErrorCode(err);
      rereadCode = code === "handle_released" || code.includes("handle_released") ? "handle_released" : code;
    }
    lastHandle = null;
    await updateStatus(`release=ok|reread=${rereadCode}`, {
      released: true,
      rereadCode
    });
  });
}
async function handleCheckUnauth() {
  await runExclusive(async () => {
    const services = ensureServices();
    let unauthPathCode = "unexpected_success";
    let unauthHandleCode = "unexpected_success";
    try {
      await services.readSelectedFile({ fileRef: UNAUTH_PATH });
    } catch (err) {
      unauthPathCode = extractErrorCode(err);
    }
    try {
      await services.readSelectedFile({ fileRef: UNKNOWN_HANDLE });
    } catch (err) {
      unauthHandleCode = extractErrorCode(err);
    }
    const pathDenied = unauthPathCode !== "unexpected_success";
    const handleDenied = unauthHandleCode !== "unexpected_success";
    await updateStatus(
      `unauth_path=${pathDenied ? "denied" : "allowed"}|unauth_handle=${handleDenied ? "denied" : "allowed"}`,
      {
        unauthPathCode,
        unauthHandleCode
      }
    );
  });
}
function wireControls() {
  document.getElementById("btn-ping")?.addEventListener("click", () => {
    void handlePing();
  });
  document.getElementById("btn-select-read")?.addEventListener("click", () => {
    void handleSelectAndRead();
  });
  document.getElementById("btn-release")?.addEventListener("click", () => {
    void handleRelease();
  });
  document.getElementById("btn-check-unauth")?.addEventListener("click", () => {
    void handleCheckUnauth();
  });
  window.addEventListener("keydown", (event) => {
    if (!event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    switch (event.key.toLowerCase()) {
      case "p":
        event.preventDefault();
        void handlePing();
        break;
      case "s":
        event.preventDefault();
        void handleSelectAndRead();
        break;
      case "r":
        event.preventDefault();
        void handleRelease();
        break;
      case "u":
        event.preventDefault();
        void handleCheckUnauth();
        break;
      default:
        break;
    }
  });
}
async function bootstrap() {
  if (typeof globalThis.process === "undefined") {
    globalThis.process = {
      env: {},
      argv: [],
      execArgv: [],
      platform: "linux",
      versions: { node: "22.0.0" },
      nextTick: (fn, ...args) => queueMicrotask(() => fn(...args))
    };
  }
  wireControls();
  const { openTrustedAppBaseContext } = await import("./dsh-kernel-base.js");
  const deviceFileReaderPlugin = await import("./device-file-reader-host.js");
  const { ctx, mount } = await openTrustedAppBaseContext();
  await mount.batch([{ id: "device-file-reader", plugin: deviceFileReaderPlugin }]);
  const services = ctx.aiappHost?.services;
  if (!services) {
    throw new Error("aiappHost.services not registered by device-file-reader");
  }
  activeServices = services;
  const capabilities = await invoke("get_host_capabilities");
  await updateStatus("ready=1 | mode=normal | ver=1.1.0", {
    ready: true,
    capabilities,
    dshVersion: "0.2.2-rc.4",
    plugin: "device-file-reader@1.1.0"
  });
}
void bootstrap().catch(async (err) => {
  const code = extractErrorCode(err);
  renderStatus(`init_error=${code.slice(0, 64)}`, { ok: false, error: code });
  try {
    await invoke("update_window_status_title", {
      statusSummary: `init_error=${code.slice(0, 64)}`
    });
  } catch {
  }
});
