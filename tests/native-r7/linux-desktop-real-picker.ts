import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface LinuxDesktopRealPickerResult {
  readyTitle: string;
  pingTitle: string;
  unauthTitle: string;
  cancelTitle: string;
  selectTitle: string;
  releaseTitle: string;
  expectedUtf8Bytes: number;
  expectedCharLength: number;
  expectedSha256Prefix: string;
}

function buildIsolatedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const allowKeys = [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'GTK_THEME',
    'GDK_BACKEND',
    'GDK_GL',
    'GSK_RENDERER',
    'NO_AT_BRIDGE',
    'WEBKIT_DISABLE_DMABUF_RENDERER',
    'WEBKIT_DISABLE_COMPOSITING_MODE',
    'LIBGL_ALWAYS_SOFTWARE',
  ];
  for (const key of allowKeys) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  env['LANG'] = 'C.UTF-8';
  env['LC_ALL'] = 'C.UTF-8';
  env['NO_AT_BRIDGE'] = env['NO_AT_BRIDGE'] ?? '1';
  env['GSK_RENDERER'] = env['GSK_RENDERER'] ?? 'cairo';
  // Explicitly ensure no AIAPP_TAURI_* or host DISPLAY/XAUTHORITY leaks in
  for (const key of Object.keys(env)) {
    if (key.startsWith('AIAPP_TAURI_')) {
      delete env[key];
    }
  }
  delete env['DISPLAY'];
  delete env['XAUTHORITY'];
  return env;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runXTool(cmd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync(cmd, args, {
    env,
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function tryXTool(cmd: string, args: string[], env: NodeJS.ProcessEnv): string | null {
  try {
    return runXTool(cmd, args, env);
  } catch {
    return null;
  }
}

async function waitFor<T>(
  fn: () => T | null | undefined | false,
  timeoutMs: number,
  label: string | (() => string),
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const val = fn();
      if (val !== null && val !== undefined && val !== false) {
        return val;
      }
    } catch (err) {
      lastErr = err;
    }
    await sleep(150);
  }
  const desc = typeof label === 'function' ? label() : label;
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for: ${desc}${lastErr ? ` (last error: ${String(lastErr)})` : ''}`,
  );
}

function findWindowIdsByName(pattern: string, env: NodeJS.ProcessEnv): string[] {
  const out = tryXTool('xdotool', ['search', '--onlyvisible', '--name', pattern], env);
  if (!out) return [];
  return out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function findZenityDialogId(mainWinId: string, env: NodeJS.ProcessEnv): string | null {
  const byName = findWindowIdsByName('Select File', env).filter((id) => id !== mainWinId);
  if (byName.length > 0) return byName[byName.length - 1]!;
  const byClassOut = tryXTool('xdotool', ['search', '--onlyvisible', '--class', 'zenity'], env);
  if (!byClassOut) return null;
  const byClass = byClassOut
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== mainWinId);
  return byClass.length > 0 ? byClass[byClass.length - 1]! : null;
}

function getWindowTitle(winId: string, env: NodeJS.ProcessEnv): string | null {
  return tryXTool('xdotool', ['getwindowname', winId], env);
}

export async function runLinuxDesktopRealPickerTest(opts: {
  tauriBin: string;
  tempFilePath: string;
  expectedContent: string;
}): Promise<LinuxDesktopRealPickerResult> {
  const { tauriBin, tempFilePath, expectedContent } = opts;
  const expectedUtf8Bytes = Buffer.byteLength(expectedContent, 'utf8');
  const expectedCharLength = expectedContent.length;
  if (expectedUtf8Bytes <= expectedCharLength) {
    throw new Error(
      `Test content must have multi-byte UTF-8 characters (utf8Bytes=${expectedUtf8Bytes} <= length=${expectedCharLength})`,
    );
  }
  const expectedSha256Prefix = createHash('sha256')
    .update(expectedContent, 'utf8')
    .digest('hex')
    .slice(0, 16);

  const isoDir = mkdtempSync(join(tmpdir(), 'aiapp-r7-xvfb-'));
  const envFile = join(isoDir, 'xvfb-env.txt');
  const baseEnv = buildIsolatedEnv();

  let child: ChildProcess | undefined;
  let stdoutLog = '';
  let stderrLog = '';

  try {
    child = spawn(
      'xvfb-run',
      [
        '-a',
        '--server-args=-screen 0 1280x800x24',
        'bash',
        '-c',
        'printf "DISPLAY=%s\\nXAUTHORITY=%s\\n" "$DISPLAY" "$XAUTHORITY" > "$1"; if command -v openbox >/dev/null 2>&1; then openbox >/dev/null 2>&1 & sleep 0.2; fi; exec "$2"',
        '_',
        envFile,
        tauriBin,
      ],
      {
        env: baseEnv,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutLog += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrLog += chunk.toString('utf8');
    });

    const isolatedEnv = await waitFor(() => {
      if (child?.exitCode !== null && child?.exitCode !== undefined) {
        throw new Error(
          `tauri-desktop exited prematurely with code ${child.exitCode}.\nstdout:\n${stdoutLog}\nstderr:\n${stderrLog}`,
        );
      }
      if (!existsSync(envFile)) return null;
      const raw = readFileSync(envFile, 'utf8');
      const dispMatch = raw.match(/^DISPLAY=(.+)$/m);
      const xauthMatch = raw.match(/^XAUTHORITY=(.*)$/m);
      if (!dispMatch || !dispMatch[1]) return null;
      const env: NodeJS.ProcessEnv = {
        ...baseEnv,
        DISPLAY: dispMatch[1].trim(),
      };
      if (xauthMatch && xauthMatch[1] && xauthMatch[1].trim().length > 0) {
        env['XAUTHORITY'] = xauthMatch[1].trim();
      }
      return env;
    }, 15_000, 'isolated xvfb DISPLAY');

    // 1. Wait for main window silent idle ready state
    const { winId: mainWinId, title: readyTitle } = await waitFor(() => {
      if (child?.exitCode !== null && child?.exitCode !== undefined) {
        throw new Error(
          `tauri-desktop exited prematurely with code ${child.exitCode}.\nstdout:\n${stdoutLog}\nstderr:\n${stderrLog}`,
        );
      }
      const ids = findWindowIdsByName('aiapp-core Tauri Desktop', isolatedEnv);
      for (const id of ids) {
        const title = getWindowTitle(id, isolatedEnv);
        if (
          title &&
          title.includes('ready=1') &&
          title.includes('mode=normal') &&
          title.includes('ver=1.1.0')
        ) {
          return { winId: id, title };
        }
      }
      return null;
    }, 20_000, () => `main window ready=1|mode=normal|ver=1.1.0 (stderr=${stderrLog.slice(-400)})`);

    // Verify via xwininfo no file picker dialog popped up automatically at startup
    const rootTree = runXTool('xwininfo', ['-root', '-tree'], isolatedEnv);
    if (/Select File/i.test(rootTree) || /zenity/i.test(rootTree)) {
      throw new Error(`Unexpected auto-opened picker dialog at startup:\n${rootTree}`);
    }

    const focusMain = () => {
      tryXTool('xdotool', ['windowactivate', '--sync', mainWinId], isolatedEnv);
      tryXTool('xdotool', ['windowfocus', '--sync', mainWinId], isolatedEnv);
    };

    // 2. Trigger Alt+P (ping)
    focusMain();
    runXTool('xdotool', ['key', 'alt+p'], isolatedEnv);
    const pingTitle = await waitFor(() => {
      const t = getWindowTitle(mainWinId, isolatedEnv);
      return t && t.includes('ping=ok|ver=1.1.0') ? t : null;
    }, 10_000, 'ping=ok|ver=1.1.0');

    // 3. Trigger Alt+U (unauthorized path & handle check)
    focusMain();
    runXTool('xdotool', ['key', 'alt+u'], isolatedEnv);
    const unauthTitle = await waitFor(() => {
      const t = getWindowTitle(mainWinId, isolatedEnv);
      return t && t.includes('unauth_path=denied|unauth_handle=denied') ? t : null;
    }, 10_000, 'unauth_path=denied|unauth_handle=denied');

    // 4. Real Cancel: Alt+S -> real zenity dialog -> Escape
    focusMain();
    runXTool('xdotool', ['key', 'alt+s'], isolatedEnv);
    const cancelDialogId = await waitFor(
      () => findZenityDialogId(mainWinId, isolatedEnv),
      10_000,
      'zenity Select File dialog (for cancel)',
    );
    tryXTool('xdotool', ['windowactivate', '--sync', cancelDialogId], isolatedEnv);
    tryXTool('xdotool', ['windowfocus', '--sync', cancelDialogId], isolatedEnv);
    tryXTool('xdotool', ['mousemove', '--window', cancelDialogId, '40', '40', 'click', '1'], isolatedEnv);
    await sleep(200);
    runXTool('xdotool', ['key', '--clearmodifiers', 'Escape'], isolatedEnv);

    let cancelRetriedEscape = false;
    let cancelRetriedClose = false;
    const cancelWaitStart = Date.now();
    const cancelTitle = await waitFor(() => {
      const t = getWindowTitle(mainWinId, isolatedEnv);
      if (t && t.includes('select=cancelled|bytes=0')) return t;
      const elapsed = Date.now() - cancelWaitStart;
      if (!cancelRetriedEscape && elapsed > 700) {
        cancelRetriedEscape = true;
        tryXTool('xdotool', ['windowactivate', '--sync', cancelDialogId], isolatedEnv);
        tryXTool('xdotool', ['windowfocus', '--sync', cancelDialogId], isolatedEnv);
        tryXTool('xdotool', ['key', '--clearmodifiers', 'Escape'], isolatedEnv);
      }
      if (!cancelRetriedClose && elapsed > 4000) {
        cancelRetriedClose = true;
        tryXTool('xdotool', ['windowclose', cancelDialogId], isolatedEnv);
      }
      return null;
    }, 10_000, () => {
      const tree = tryXTool('xwininfo', ['-root', '-tree'], isolatedEnv) ?? '';
      const mainT = getWindowTitle(mainWinId, isolatedEnv) ?? '';
      return `select=cancelled|bytes=0 (mainTitle=${mainT}, cancelDialogId=${cancelDialogId}, tree=${tree.slice(0, 600)})`;
    });

    // 5. Real Select + UTF-8 byte count: Alt+S -> real zenity dialog -> Ctrl+L -> paste path -> Return
    const xclipChild = spawn('xclip', ['-selection', 'clipboard'], {
      env: isolatedEnv,
      stdio: ['pipe', 'ignore', 'ignore'],
      detached: true,
    });
    xclipChild.stdin?.end(tempFilePath, 'utf8');
    xclipChild.unref();
    await sleep(150);

    focusMain();
    runXTool('xdotool', ['key', 'alt+s'], isolatedEnv);
    const selectDialogId = await waitFor(
      () => findZenityDialogId(mainWinId, isolatedEnv),
      10_000,
      'zenity Select File dialog (for select)',
    );
    tryXTool('xdotool', ['windowactivate', '--sync', selectDialogId], isolatedEnv);
    tryXTool('xdotool', ['windowfocus', '--sync', selectDialogId], isolatedEnv);
    tryXTool('xdotool', ['mousemove', '--window', selectDialogId, '40', '40', 'click', '1'], isolatedEnv);
    await sleep(250);
    runXTool('xdotool', ['key', '--clearmodifiers', 'ctrl+l'], isolatedEnv);
    await sleep(200);
    runXTool('xdotool', ['key', '--clearmodifiers', 'ctrl+v'], isolatedEnv);
    await sleep(200);
    runXTool('xdotool', ['key', '--clearmodifiers', 'Return'], isolatedEnv);
    await sleep(300);
    if (findZenityDialogId(mainWinId, isolatedEnv)) {
      tryXTool('xdotool', ['key', '--clearmodifiers', 'Return'], isolatedEnv);
    }

    const expectedSelectFragment = `select=ok|utf8Bytes=${expectedUtf8Bytes}|sha256=${expectedSha256Prefix}`;
    const selectTitle = await waitFor(
      () => {
        const t = getWindowTitle(mainWinId, isolatedEnv);
        return t && t.includes(expectedSelectFragment) ? t : null;
      },
      10_000,
      () => `${expectedSelectFragment} (lastTitle=${getWindowTitle(mainWinId, isolatedEnv)}, dialog=${findZenityDialogId(mainWinId, isolatedEnv)})`,
    );
    try {
      if (xclipChild.pid) process.kill(-xclipChild.pid, 'SIGKILL');
    } catch {
      // Ignore
    }

    // 6. Handle release: Alt+R
    focusMain();
    await sleep(150);
    runXTool('xdotool', ['key', 'alt+r'], isolatedEnv);
    const releaseTitle = await waitFor(() => {
      const t = getWindowTitle(mainWinId, isolatedEnv);
      return t && t.includes('release=ok|reread=handle_released') ? t : null;
    }, 10_000, 'release=ok|reread=handle_released');

    return {
      readyTitle,
      pingTitle,
      unauthTitle,
      cancelTitle,
      selectTitle,
      releaseTitle,
      expectedUtf8Bytes,
      expectedCharLength,
      expectedSha256Prefix,
    };
  } finally {
    if (child?.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Ignore if already exited
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
    }
    rmSync(isoDir, { recursive: true, force: true });
  }
}
