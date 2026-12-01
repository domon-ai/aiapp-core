export function createRequire() {
  return function require(id) {
    throw new Error(`node:module require("${String(id)}") is not supported in Tauri WebView host`);
  };
}

export function fileURLToPath(u) {
  return String(u);
}

export function dirname(p) {
  const s = String(p);
  const idx = s.lastIndexOf('/');
  return idx <= 0 ? '/' : s.slice(0, idx);
}

export function resolve(...parts) {
  return parts.join('/');
}

export function join(...parts) {
  return parts.join('/');
}

export default {
  createRequire,
  fileURLToPath,
  dirname,
  resolve,
  join,
};
