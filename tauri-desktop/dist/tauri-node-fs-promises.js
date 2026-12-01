// Tauri v2 bridge for `node:fs/promises`.
// Forwards `readFile(target, encoding)` to Tauri's `read_scoped_file` command,
// which enforces opaque `aiapp-file-ref://<token>` handles via `ScopedFileRegistry`.

function invokeTauri(cmd, args) {
  const tauriInvoke = globalThis.__TAURI__?.core?.invoke;
  if (typeof tauriInvoke !== 'function') {
    throw new Error('Tauri IPC runtime (__TAURI__.core.invoke) is unavailable');
  }
  return tauriInvoke(cmd, args);
}

export async function readFile(target, _options) {
  if (typeof target !== 'string' || target.length === 0) {
    throw new Error('node:fs/promises.readFile: fileRef string is required');
  }
  return await invokeTauri('read_scoped_file', { fileRef: target });
}

export default { readFile };
