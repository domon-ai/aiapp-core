import { resolveAndVerifyKernelIdentity } from './kernel-identity.js';

interface HostCapabilities {
  platform: string;
  supportsDeviceFileRead: boolean;
  buildMode: string;
  hasTestHarnessCommands: boolean;
}

interface SelectFileResponse {
  status: 'selected' | 'cancelled';
  handle?: string;
  displayName?: string | null;
  platform: string;
}

interface PingResponse {
  ok: boolean;
  plugin: string;
  version: string;
  capabilities: string[];
}

interface ReadSelectedFileResponse {
  ok: boolean;
  version: string;
  fileRef: string;
  content: string;
  utf8Bytes: number;
  bytes: number;
  charLength: number;
}

interface DeviceFileReaderServices {
  ping(): Promise<PingResponse>;
  readSelectedFile(input: { fileRef: string }): Promise<ReadSelectedFileResponse>;
}

type TauriInvokeFn = <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

const UNKNOWN_HANDLE = 'aiapp-file-ref://00000000-0000-0000-0000-000000000000';
const UNAUTH_PATH = '/etc/hostname';

let activeServices: DeviceFileReaderServices | null = null;
let lastHandle: string | null = null;
let busy = false;

function getInvoke(): TauriInvokeFn {
  const tauriGlobal = (globalThis as { __TAURI__?: { core?: { invoke?: TauriInvokeFn } } }).__TAURI__;
  const fn = tauriGlobal?.core?.invoke;
  if (typeof fn !== 'function') {
    throw new Error('__TAURI__.core.invoke is unavailable');
  }
  return fn;
}

async function invoke<T = unknown>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  return await getInvoke()(cmd, args);
}

function extractErrorCode(err: unknown): string {
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; message?: unknown };
    if (typeof rec.code === 'string' && rec.code.length > 0) {
      return rec.code;
    }
    if (typeof rec.message === 'string' && rec.message.length > 0) {
      return rec.message;
    }
  }
  return String(err);
}

async function sha256HexFull(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < view.length; i += 1) {
    hex += view[i].toString(16).padStart(2, '0');
  }
  return hex;
}

async function handleFingerprintHex16(handle: string): Promise<string> {
  return (await sha256HexFull(handle)).slice(0, 16);
}

function renderStatus(statusSummary: string, details: unknown): void {
  const summaryEl = document.getElementById('status-summary');
  const detailsEl = document.getElementById('details-output');
  if (summaryEl) {
    summaryEl.textContent = statusSummary;
  }
  if (detailsEl) {
    detailsEl.textContent = JSON.stringify(details, null, 2);
    detailsEl.setAttribute('aria-label', JSON.stringify(details));
  }
  document.title = `aiapp-core Tauri Desktop | ${statusSummary}`;
}

async function updateStatus(statusSummary: string, details: unknown): Promise<void> {
  renderStatus(statusSummary, details);
  await invoke('update_window_status_title', { statusSummary });
}

function ensureServices(): DeviceFileReaderServices {
  if (!activeServices) {
    throw new Error('DSH plugin services are not mounted');
  }
  return activeServices;
}

async function runExclusive(action: () => Promise<void>): Promise<void> {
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

async function handlePing(): Promise<void> {
  await runExclusive(async () => {
    const services = ensureServices();
    const ping = await services.ping();
    await updateStatus(`ping=ok|ver=${ping.version}`, { ping });
  });
}

async function handleSelectAndRead(): Promise<void> {
  await runExclusive(async () => {
    const services = ensureServices();
    const sel = await invoke<SelectFileResponse>('select_scoped_file');
    if (!sel || sel.status === 'cancelled') {
      await updateStatus('select=cancelled|bytes=0', {
        status: 'cancelled',
        platform: sel?.platform ?? 'unknown',
        bytes: 0,
        handleIssued: false,
      });
      return;
    }
    if (!sel.handle) {
      throw new Error('select_scoped_file returned selected without handle');
    }
    lastHandle = sel.handle;
    const res = await services.readSelectedFile({ fileRef: sel.handle });
    const sha256Full = await sha256HexFull(res.content);
    const sha256Prefix = sha256Full.slice(0, 16);
    const handleScheme = sel.handle.startsWith('aiapp-file-ref://') ? 'aiapp-file-ref://' : 'invalid';
    const handleFingerprint = await handleFingerprintHex16(sel.handle);
    await updateStatus(`select=ok|utf8Bytes=${res.utf8Bytes}|sha256=${sha256Prefix}`, {
      status: 'selected',
      platform: sel.platform,
      displayName: sel.displayName ?? null,
      version: res.version,
      utf8Bytes: res.utf8Bytes,
      charLength: res.charLength,
      sha256Full,
      sha256Prefix16: sha256Prefix,
      handleScheme,
      handleFingerprint,
    });
  });
}

async function handleRelease(): Promise<void> {
  await runExclusive(async () => {
    const services = ensureServices();
    if (!lastHandle) {
      await updateStatus('release=err|reread=no_handle', { ok: false, reason: 'no_handle' });
      return;
    }
    const targetHandle = lastHandle;
    const handleFingerprint = await handleFingerprintHex16(targetHandle);
    await invoke('release_scoped_file', { fileRef: targetHandle });

    let rereadCode = 'unexpected_success';
    try {
      await services.readSelectedFile({ fileRef: targetHandle });
    } catch (err) {
      const code = extractErrorCode(err);
      rereadCode = code === 'handle_released' || code.includes('handle_released')
        ? 'handle_released'
        : code;
    }
    lastHandle = null;
    await updateStatus(`release=ok|reread=${rereadCode}`, {
      released: true,
      rereadCode,
      handleFingerprint,
      rereadHandleFingerprint: handleFingerprint,
    });
  });
}

async function handleCheckUnauth(): Promise<void> {
  await runExclusive(async () => {
    const services = ensureServices();
    let unauthPathCode = 'unexpected_success';
    let unauthHandleCode = 'unexpected_success';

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

    const pathDenied = unauthPathCode !== 'unexpected_success';
    const handleDenied = unauthHandleCode !== 'unexpected_success';
    await updateStatus(
      `unauth_path=${pathDenied ? 'denied' : 'allowed'}|unauth_handle=${handleDenied ? 'denied' : 'allowed'}`,
      {
        unauthPathCode,
        unauthHandleCode,
      },
    );
  });
}

function wireControls(): void {
  document.getElementById('btn-ping')?.addEventListener('click', () => {
    void handlePing();
  });
  document.getElementById('btn-select-read')?.addEventListener('click', () => {
    void handleSelectAndRead();
  });
  document.getElementById('btn-release')?.addEventListener('click', () => {
    void handleRelease();
  });
  document.getElementById('btn-check-unauth')?.addEventListener('click', () => {
    void handleCheckUnauth();
  });

  window.addEventListener('keydown', (event: KeyboardEvent) => {
    if (!event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    switch (event.key.toLowerCase()) {
      case 'p':
        event.preventDefault();
        void handlePing();
        break;
      case 's':
        event.preventDefault();
        void handleSelectAndRead();
        break;
      case 'r':
        event.preventDefault();
        void handleRelease();
        break;
      case 'u':
        event.preventDefault();
        void handleCheckUnauth();
        break;
      default:
        break;
    }
  });
}

async function bootstrap(): Promise<void> {
  if (typeof (globalThis as { process?: unknown }).process === 'undefined') {
    (globalThis as { process: unknown }).process = {
      env: {},
      argv: [],
      execArgv: [],
      platform: 'linux',
      versions: { node: '22.0.0' },
      nextTick: (fn: (...args: unknown[]) => void, ...args: unknown[]) =>
        queueMicrotask(() => fn(...args)),
    };
  }

  wireControls();

  const { openTrustedAppBaseContext, hostLoaderStatus } = await import('./dsh-kernel-base.js');
  const deviceFileReaderPlugin = await import('./device-file-reader-host.js');

  const { ctx, mount } = await openTrustedAppBaseContext();
  await mount.batch([{ id: 'device-file-reader', plugin: deviceFileReaderPlugin }]);

  const loaderStatus = hostLoaderStatus(ctx) as {
    implementation?: string;
    entries?: Array<{ id: string; active: boolean }>;
  };
  const loaderEntry = loaderStatus.entries?.find((entry) => entry.id === 'device-file-reader');
  const loaderActive = loaderEntry?.active === true;
  if (!loaderActive) {
    throw new Error('device-file-reader loader entry is not active');
  }

  const services = ctx.aiappHost?.services as DeviceFileReaderServices | undefined;
  if (!services) {
    throw new Error('aiappHost.services not registered by device-file-reader');
  }
  activeServices = services;

  const { declaredSelection, runtimeProof } = await resolveAndVerifyKernelIdentity(loaderActive);

  const shortCommit = declaredSelection.upstreamCommit.slice(0, 8);
  const bannerEl = document.getElementById('kernel-banner');
  if (bannerEl) {
    bannerEl.textContent = `DSH Kernel ${declaredSelection.upstreamTag} (${shortCommit}) + device-file-reader@1.1.0`;
  }

  const capabilities = await invoke<HostCapabilities>('get_host_capabilities');
  const statusSummary = `ready=1|mode=normal|ver=1.1.0|tag=${declaredSelection.upstreamTag}|c=${shortCommit}|ksha=${runtimeProof.loadedKernelSha256.slice(7, 19)}`.slice(0, 160);
  await updateStatus(statusSummary, {
    ready: true,
    capabilities,
    plugin: 'device-file-reader@1.1.0',
    declaredSelection,
    runtimeProof,
  });
}

void bootstrap().catch(async (err) => {
  const code = extractErrorCode(err);
  renderStatus(`init_error=${code.slice(0, 64)}`, { ok: false, error: code });
  try {
    await invoke('update_window_status_title', {
      statusSummary: `init_error=${code.slice(0, 64)}`,
    });
  } catch {
    // ignore if Tauri IPC is unavailable
  }
});
