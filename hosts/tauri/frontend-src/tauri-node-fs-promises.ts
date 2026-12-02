// Tauri v2 bridge for `node:fs/promises`.
// Forwards `readFile(target, encoding)` to Tauri's `read_scoped_file` command,
// extracting `res.content` and preserving structured NativeFsError (including `code`).

interface TauriReadFileResponse {
  content: string;
  utf8Bytes?: number;
  platform?: string;
}

type TauriInvokeFn = <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

function getTauriInvoke(): TauriInvokeFn {
  const tauriGlobal = (globalThis as { __TAURI__?: { core?: { invoke?: TauriInvokeFn } } }).__TAURI__;
  const tauriInvoke = tauriGlobal?.core?.invoke;
  if (typeof tauriInvoke !== 'function') {
    throw Object.assign(new Error('Tauri IPC runtime (__TAURI__.core.invoke) is unavailable'), {
      code: 'unsupported',
    });
  }
  return tauriInvoke;
}

export async function readFile(target: string, _options?: unknown): Promise<string> {
  if (typeof target !== 'string' || target.length === 0) {
    throw Object.assign(new Error('node:fs/promises.readFile: fileRef string is required'), {
      code: 'invalid_input',
    });
  }
  const tauriInvoke = getTauriInvoke();
  const res = await tauriInvoke<TauriReadFileResponse | string>('read_scoped_file', {
    fileRef: target,
  });
  if (typeof res === 'string') {
    return res;
  }
  if (res && typeof res.content === 'string') {
    return res.content;
  }
  throw Object.assign(new Error('read_scoped_file returned an invalid payload'), {
    code: 'io_error',
  });
}

export default { readFile };
