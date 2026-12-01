// tauri-desktop/frontend-src/tauri-node-stub.ts
function createRequire() {
  return function require2(id) {
    throw new Error(`node:module require("${String(id)}") is not supported in Tauri WebView host`);
  };
}
function fileURLToPath(u) {
  return String(u);
}
function dirname(p) {
  const s = String(p);
  const idx = s.lastIndexOf("/");
  return idx <= 0 ? "/" : s.slice(0, idx);
}
function resolve(...parts) {
  return parts.join("/");
}
function join(...parts) {
  return parts.join("/");
}
var tauri_node_stub_default = {
  createRequire,
  fileURLToPath,
  dirname,
  resolve,
  join
};
export {
  createRequire,
  tauri_node_stub_default as default,
  dirname,
  fileURLToPath,
  join,
  resolve
};
