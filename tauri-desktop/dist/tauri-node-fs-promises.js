// tauri-desktop/frontend-src/tauri-node-fs-promises.ts
function getTauriInvoke() {
  const tauriGlobal = globalThis.__TAURI__;
  const tauriInvoke = tauriGlobal?.core?.invoke;
  if (typeof tauriInvoke !== "function") {
    throw Object.assign(new Error("Tauri IPC runtime (__TAURI__.core.invoke) is unavailable"), {
      code: "unsupported"
    });
  }
  return tauriInvoke;
}
async function readFile(target, _options) {
  if (typeof target !== "string" || target.length === 0) {
    throw Object.assign(new Error("node:fs/promises.readFile: fileRef string is required"), {
      code: "invalid_input"
    });
  }
  const tauriInvoke = getTauriInvoke();
  const res = await tauriInvoke("read_scoped_file", {
    fileRef: target
  });
  if (typeof res === "string") {
    return res;
  }
  if (res && typeof res.content === "string") {
    return res.content;
  }
  throw Object.assign(new Error("read_scoped_file returned an invalid payload"), {
    code: "io_error"
  });
}
var tauri_node_fs_promises_default = { readFile };
export {
  tauri_node_fs_promises_default as default,
  readFile
};
