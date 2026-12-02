export function createRequire(): (id: string) => never {
  return function require(id: string): never {
    throw new Error(`node:module require("${String(id)}") is not supported in Tauri WebView host`);
  };
}

export function fileURLToPath(u: unknown): string {
  return String(u);
}

export function dirname(p: unknown): string {
  const s = String(p);
  const idx = s.lastIndexOf('/');
  return idx <= 0 ? '/' : s.slice(0, idx);
}

export function resolve(...parts: string[]): string {
  return parts.join('/');
}

export function join(...parts: string[]): string {
  return parts.join('/');
}

export default {
  createRequire,
  fileURLToPath,
  dirname,
  resolve,
  join,
};
