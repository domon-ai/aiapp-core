// hosts/tauri/frontend-src/kernel-identity.ts
var KernelIdentityError = class extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.name = "KernelIdentityError";
    this.code = code;
  }
};
function expectNonEmptyString(value, field) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new KernelIdentityError("kernel_identity_invalid", `Missing or invalid ${field} in bundle-manifest.json`);
  }
  return value;
}
async function computeSha256Prefixed(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < view.length; i += 1) {
    const byte = view[i];
    if (byte === void 0) {
      throw new KernelIdentityError("kernel_digest_mismatch", "kernel_digest_mismatch: unexpected digest read");
    }
    hex += byte.toString(16).padStart(2, "0");
  }
  return `sha256:${hex}`;
}
async function resolveAndVerifyKernelIdentity(loaderActive) {
  const [manifestRes, kernelRes] = await Promise.all([
    fetch("./bundle-manifest.json", { cache: "no-store" }),
    fetch("./dsh-kernel-base.js", { cache: "no-store" })
  ]);
  if (!manifestRes.ok) {
    throw new KernelIdentityError(
      "kernel_manifest_fetch_failed",
      `Failed to fetch bundle-manifest.json: HTTP ${manifestRes.status}`
    );
  }
  if (!kernelRes.ok) {
    throw new KernelIdentityError(
      "kernel_artifact_fetch_failed",
      `Failed to fetch dsh-kernel-base.js: HTTP ${kernelRes.status}`
    );
  }
  const manifest = await manifestRes.json();
  const kernelBytes = await kernelRes.arrayBuffer();
  const loadedKernelByteSize = kernelBytes.byteLength;
  const loadedKernelSha256 = await computeSha256Prefixed(kernelBytes);
  const expectedSha256 = manifest.executionTarget?.kernelArtifactSha256;
  const expectedByteSize = manifest.executionTarget?.kernelByteSize;
  if (typeof expectedSha256 !== "string" || typeof expectedByteSize !== "number") {
    throw new KernelIdentityError(
      "kernel_digest_mismatch",
      "kernel_digest_mismatch: missing executionTarget.kernelArtifactSha256 or kernelByteSize"
    );
  }
  if (loadedKernelSha256 !== expectedSha256 || loadedKernelByteSize !== expectedByteSize) {
    throw new KernelIdentityError(
      "kernel_digest_mismatch",
      `kernel_digest_mismatch: expected (${expectedSha256}, ${expectedByteSize} bytes), got (${loadedKernelSha256}, ${loadedKernelByteSize} bytes)`
    );
  }
  const sel = manifest.declaredSelection;
  if (!sel || typeof sel !== "object") {
    throw new KernelIdentityError(
      "kernel_identity_invalid",
      "Missing declaredSelection in bundle-manifest.json"
    );
  }
  const declaredSelection = {
    kernelVersion: expectNonEmptyString(sel.kernelVersion, "declaredSelection.kernelVersion"),
    upstreamTag: expectNonEmptyString(sel.upstreamTag, "declaredSelection.upstreamTag"),
    upstreamCommit: expectNonEmptyString(sel.upstreamCommit, "declaredSelection.upstreamCommit"),
    targetHost: expectNonEmptyString(sel.targetHost, "declaredSelection.targetHost"),
    transformId: expectNonEmptyString(sel.transformId, "declaredSelection.transformId"),
    manifestSha256: expectNonEmptyString(sel.manifestSha256, "declaredSelection.manifestSha256")
  };
  const moduleGraphDigest = expectNonEmptyString(
    manifest.executionTarget?.moduleGraphDigest,
    "executionTarget.moduleGraphDigest"
  );
  const pluginHostSha256 = expectNonEmptyString(
    manifest.bundledHostSha256,
    "bundledHostSha256"
  );
  return {
    declaredSelection,
    runtimeProof: {
      kernelMounted: true,
      loaderActive,
      loadedKernelSha256,
      loadedKernelByteSize,
      moduleGraphDigest,
      pluginHostSha256
    }
  };
}

// hosts/tauri/frontend-src/app.ts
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
async function sha256HexFull(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < view.length; i += 1) {
    hex += view[i].toString(16).padStart(2, "0");
  }
  return hex;
}
async function handleFingerprintHex16(handle) {
  return (await sha256HexFull(handle)).slice(0, 16);
}
function renderStatus(statusSummary, details) {
  const summaryEl = document.getElementById("status-summary");
  const detailsEl = document.getElementById("details-output");
  if (summaryEl) {
    summaryEl.textContent = statusSummary;
  }
  if (detailsEl) {
    detailsEl.textContent = JSON.stringify(details, null, 2);
    detailsEl.setAttribute("aria-label", JSON.stringify(details));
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
        platform: sel?.platform ?? "unknown",
        bytes: 0,
        handleIssued: false
      });
      return;
    }
    if (!sel.handle) {
      throw new Error("select_scoped_file returned selected without handle");
    }
    lastHandle = sel.handle;
    const res = await services.readSelectedFile({ fileRef: sel.handle });
    const sha256Full = await sha256HexFull(res.content);
    const sha256Prefix = sha256Full.slice(0, 16);
    const handleScheme = sel.handle.startsWith("aiapp-file-ref://") ? "aiapp-file-ref://" : "invalid";
    const handleFingerprint = await handleFingerprintHex16(sel.handle);
    await updateStatus(`select=ok|utf8Bytes=${res.utf8Bytes}|sha256=${sha256Prefix}`, {
      status: "selected",
      platform: sel.platform,
      displayName: sel.displayName ?? null,
      version: res.version,
      utf8Bytes: res.utf8Bytes,
      charLength: res.charLength,
      sha256Full,
      sha256Prefix16: sha256Prefix,
      handleScheme,
      handleFingerprint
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
    const handleFingerprint = await handleFingerprintHex16(targetHandle);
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
      rereadCode,
      handleFingerprint,
      rereadHandleFingerprint: handleFingerprint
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
  const { openTrustedAppBaseContext, hostLoaderStatus } = await import("./dsh-kernel-base.js");
  const deviceFileReaderPlugin = await import("./device-file-reader-host.js");
  const { ctx, mount } = await openTrustedAppBaseContext();
  await mount.batch([{ id: "device-file-reader", plugin: deviceFileReaderPlugin }]);
  const loaderStatus = hostLoaderStatus(ctx);
  const loaderEntry = loaderStatus.entries?.find((entry) => entry.id === "device-file-reader");
  const loaderActive = loaderEntry?.active === true;
  if (!loaderActive) {
    throw new Error("device-file-reader loader entry is not active");
  }
  const services = ctx.aiappHost?.services;
  if (!services) {
    throw new Error("aiappHost.services not registered by device-file-reader");
  }
  activeServices = services;
  const { declaredSelection, runtimeProof } = await resolveAndVerifyKernelIdentity(loaderActive);
  const shortCommit = declaredSelection.upstreamCommit.slice(0, 8);
  const bannerEl = document.getElementById("kernel-banner");
  if (bannerEl) {
    bannerEl.textContent = `DSH Kernel ${declaredSelection.upstreamTag} (${shortCommit}) + device-file-reader@1.1.0`;
  }
  const capabilities = await invoke("get_host_capabilities");
  const statusSummary = `ready=1|mode=normal|ver=1.1.0|tag=${declaredSelection.upstreamTag}|c=${shortCommit}|ksha=${runtimeProof.loadedKernelSha256.slice(7, 19)}`.slice(0, 160);
  await updateStatus(statusSummary, {
    ready: true,
    capabilities,
    plugin: "device-file-reader@1.1.0",
    declaredSelection,
    runtimeProof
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
