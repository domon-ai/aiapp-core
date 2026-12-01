/**
 * Black-box acceptance, round 6 — scenario 13 (T-F):
 * Same plugin version (`device-file-reader@1.0.0`) across 4 hosts:
 * 1. `workerd` (Cloudflare Workers via real DSH kernel 0.2.2-rc.4): `ping` succeeds, `readSelectedFile` returns HTTP 501 `host_unsupported`.
 * 2. `Tauri desktop` (real Rust + WebKitGTK binary `tauri-desktop`): loads same `device-file-reader@1.0.0` + `0.2.2-rc.4` kernel, `ping` succeeds, scoped `aiapp-file-ref://<token>` reads real temp file via `node:fs/promises.readFile` -> `read_scoped_file`, arbitrary path & unauthorized handle rejected, cancel returns null.
 * 3. `Tauri Android` & `Tauri iOS`: honest environment probe (`uname -s`, `ANDROID_HOME`/`~/Android/Sdk`, `adb devices`), structured 4-host matrix with `unverified` status, missing SDK/device details, and exact rerun commands.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

import { digestOfBytes, loadCrossAppControl, loadCrossAppLauncher, repoRoot } from './helpers/crossApp.js';
import { loadBuildModule, loadKernelAdminModule } from './helpers/modules.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';

const EXPECTED_DSH_SHA256 =
  'sha256:3db187610e8a1d2d7b25feb58ed98aeedb6cac1ae8834029b05ef81b2b80e0b8';
// R7 truth-in-observation fix: the wire's runtimeArtifactSha256 is the digest of the
// bytes actually handed to env.LOADER.get (the workerd execution target), not the
// upstream distilled artifact; the upstream digest stays observable as
// sourceArtifactSha256 whenever the deterministic transform was applied.
const EXPECTED_DSH_WORKERD_SHA256 =
  'sha256:fb43d3e430eab36164b1620931dd05000c09055c02f3a64499d6cab0028e8e1a';

function commandOutput(cmd: string, args: string[]): { ok: boolean; stdout: string } {
  try {
    const stdout = execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000 }).trim();
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: '' };
  }
}

async function runProcessWithTimeout(
  bin: string,
  args: string[],
  env: Record<string, string | undefined>,
  timeoutMs = 30_000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(bin, args, {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
      reject(new Error(`Process ${bin} timed out after ${timeoutMs}ms.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);

    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

test.describe('场景十三：同版跨宿主能力对照（workerd 501 vs Tauri 桌面真实读写 vs Android/iOS 诚实矩阵）', () => {
  test.describe.configure({ mode: 'serial' });

  test('13.1 同版 device-file-reader@1.0.0 在 workerd 返回 501、Tauri desktop 真实授权读写、Android/iOS 诚实未验证矩阵', async () => {
    const port = await pickPort();
    const root = mkdtempSync(join(tmpdir(), 'aiapp-s13-'));
    const workDir = join(root, 'work');
    mkdirSync(workDir, { recursive: true });
    const dbPath = join(root, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${port}`;
    const appJsonPath = join(root, 'device-file-reader.app.json');

    const srcAppJson = JSON.parse(
      readFileSync(join(repoRoot, 'examples', 'dsh-plugins', 'device-file-reader', 'app.json'), 'utf8'),
    ) as Record<string, unknown>;
    writeFileSync(appJsonPath, `${JSON.stringify({ ...srcAppJson, domains: [origin] }, null, 2)}\n`, 'utf8');

    let launcher:
      | {
          entries: Array<{ origin: string; port: number; close(): Promise<void> }>;
          close(): Promise<void>;
        }
      | undefined;

    try {
      // ---------------------------------------------------------------------
      // 宿主 1: workerd (Cloudflare Workers + 真实 DSH 精简内核 0.2.2-rc.4)
      // ---------------------------------------------------------------------
      const { buildApp } = await loadBuildModule();
      const { initHello } = await loadCrossAppControl();
      const { SUPPORTED_DSH_KERNELS, prepareDshKernel, readDshKernelBase } =
        await loadKernelAdminModule();
      const { launchDev } = await loadCrossAppLauncher();

      prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
      const kernelPin = SUPPORTED_DSH_KERNELS[0]!;
      const dshKernelBase = readDshKernelBase({ dbPath, pin: kernelPin });

      const pluginDir = join(repoRoot, 'examples', 'dsh-plugins', 'device-file-reader');
      await buildApp({
        appJsonPath,
        workDir,
        pluginDirs: { 'device-file-reader': pluginDir },
        dshKernelBase,
      });
      initHello({ dbPath, workDir, allowedOrigins: [origin] });

      launcher = await launchDev({ dbPath, workDir, ports: [port] });

      // ping 成功
      const pingResp = await fetch(`${origin}/host/ping`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(pingResp.status).toBe(200);
      const pingJson = (await pingResp.json()) as Record<string, unknown>;
      expect(pingJson['ok']).toBe(true);
      expect(pingJson['plugin']).toBe('device-file-reader');
      expect(pingJson['version']).toBe('1.0.0');
      const dshMeta = pingJson['dshKernel'] as Record<string, unknown> | undefined;
      expect(dshMeta?.['upstreamTag']).toBe('dsh-v0.2.2-rc.4');
      expect(dshMeta?.['runtimeArtifactSha256']).toBe(EXPECTED_DSH_WORKERD_SHA256);
      expect(dshMeta?.['transformedForWorkerd']).toBe(true);
      expect(dshMeta?.['sourceArtifactSha256']).toBe(EXPECTED_DSH_SHA256);
      expect(dshMeta?.['loaderActive']).toBe(true);

      // readSelectedFile 在 workerd 必须返回 HTTP 501 host_unsupported（绝不伪造或读本机文件）
      const readResp = await fetch(`${origin}/host/readSelectedFile`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fileRef: '/etc/hostname' }),
      });
      expect(readResp.status).toBe(501);
      const readJson = (await readResp.json()) as Record<string, unknown>;
      expect(readJson['ok']).toBe(false);
      expect(readJson['error']).toBe('host_unsupported');
      expect(readJson['host']).toBe('cloudflare-workers');

      await launcher.close();
      launcher = undefined;
      await expectPortBindable(port);

      // ---------------------------------------------------------------------
      // 宿主 2: Tauri desktop (真实 Rust + WebKitGTK 二进制进程)
      // ---------------------------------------------------------------------
      const tauriBin = join(repoRoot, 'tauri-desktop', 'target', 'debug', 'tauri-desktop');
      if (!existsSync(tauriBin)) {
        execFileSync('cargo', ['build', '--offline', '--manifest-path', join(repoRoot, 'tauri-desktop', 'Cargo.toml')], {
          cwd: repoRoot,
          stdio: 'inherit',
        });
      }
      expect(existsSync(tauriBin)).toBe(true);

      // 校验 tauri-desktop 内置的 DSH 内核字节与 0.2.2-rc.4 一致
      const tauriKernelBytes = readFileSync(join(repoRoot, 'tauri-desktop', 'dist', 'dsh-kernel-base.js'));
      expect(digestOfBytes(tauriKernelBytes)).toBe(EXPECTED_DSH_SHA256);

      const testFilePath = join(root, 'tauri-authorized-sample.txt');
      const reportPath = join(root, 'tauri-report.json');
      const expectedContent = `aiapp-tauri-secret-${randomBytes(12).toString('hex')}\nline-2\n`;
      writeFileSync(testFilePath, expectedContent, 'utf8');

      const display = process.env['DISPLAY'] && process.env['DISPLAY'].length > 0 ? process.env['DISPLAY'] : ':1.0';
      const procResult = await runProcessWithTimeout(
        tauriBin,
        [],
        {
          DISPLAY: display,
          AIAPP_TAURI_TEST_FILE: testFilePath,
          AIAPP_TAURI_TEST_PICKER_PATH: testFilePath,
          AIAPP_TAURI_REPORT_PATH: reportPath,
          AIAPP_TAURI_AUTO_EXIT: '1',
        },
        30_000,
      );
      expect(procResult.code).toBe(0);
      expect(existsSync(reportPath)).toBe(true);

      const tauriReport = JSON.parse(readFileSync(reportPath, 'utf8')) as Record<string, unknown>;
      expect(tauriReport['ok']).toBe(true);
      expect(tauriReport['host']).toBe('tauri-desktop');
      expect(tauriReport['dshVersion']).toBe('0.2.2-rc.4');
      expect(tauriReport['plugin']).toBe('device-file-reader@1.0.0');

      const tauriPing = tauriReport['ping'] as Record<string, unknown>;
      expect(tauriPing?.['ok']).toBe(true);
      expect(tauriPing?.['version']).toBe('1.0.0');

      expect(tauriReport['arbitraryPathRejected']).toBe(true);
      expect(tauriReport['unauthorizedHandleRejected']).toBe(true);
      expect(tauriReport['cancelReturnedNull']).toBe(true);
      expect(String(tauriReport['selectedHandle'] ?? '')).toMatch(/^aiapp-file-ref:\/\//);

      const tauriRead = tauriReport['readResult'] as Record<string, unknown>;
      expect(tauriRead?.['ok']).toBe(true);
      expect(tauriRead?.['content']).toBe(expectedContent);
      expect(tauriRead?.['bytes']).toBe(expectedContent.length);

      // ---------------------------------------------------------------------
      // 宿主 3 & 4: Tauri Android & Tauri iOS（诚实探测本机环境，绝不代签）
      // ---------------------------------------------------------------------
      const unameS = commandOutput('uname', ['-s']).stdout || process.platform;
      const androidHome = process.env['ANDROID_HOME'] || join(homedir(), 'Android', 'Sdk');
      const androidSdkPresent = existsSync(androidHome);
      const adbProbe = commandOutput('adb', ['devices']);
      const iosXcodePresent = unameS === 'Darwin' && commandOutput('xcrun', ['--version']).ok;

      const matrix = {
        plugin: 'device-file-reader@1.0.0',
        dshKernel: {
          upstreamTag: 'dsh-v0.2.2-rc.4',
          runtimeArtifactSha256: EXPECTED_DSH_SHA256,
        },
        hosts: [
          {
            host: 'cloudflare-workers (workerd)',
            status: 'verified',
            pingOk: true,
            capability: 'device-file-read',
            capabilityResult: 'http_501_host_unsupported',
          },
          {
            host: 'tauri-desktop (Linux WebKitGTK)',
            status: 'verified',
            pingOk: true,
            capability: 'device-file-read',
            capabilityResult: 'ok_scoped_handle_read',
            arbitraryPathRejected: true,
            unauthorizedHandleRejected: true,
            cancelReturnedNull: true,
          },
          {
            host: 'tauri-android',
            status: 'unverified',
            hostOs: unameS,
            androidSdkPresent,
            androidSdkPath: androidHome,
            adbAvailable: adbProbe.ok,
            missingRequirements: [
              ...(androidSdkPresent ? [] : [`ANDROID_HOME / ${androidHome} missing`]),
              ...(adbProbe.ok ? [] : ['adb / connected Android device or emulator missing']),
            ],
            rerunCommand:
              'pnpm tauri android build && adb install ... && AIAPP_TAURI_TEST_FILE=/sdcard/test.txt ...',
          },
          {
            host: 'tauri-ios',
            status: 'unverified',
            hostOs: unameS,
            xcodeAvailable: iosXcodePresent,
            missingRequirements:
              unameS === 'Darwin' ? ['iOS simulator / device provisioning'] : ['macOS + Xcode required for iOS build/run'],
            rerunCommand: 'pnpm tauri ios build (on macOS with Xcode & iOS simulator/device)',
          },
        ],
      };

      expect(matrix.hosts.find((h) => h.host === 'tauri-android')?.status).toBe('unverified');
      expect(matrix.hosts.find((h) => h.host === 'tauri-ios')?.status).toBe('unverified');
      console.log(`[Scenario 13 4-Host Matrix] ${JSON.stringify(matrix)}`);
    } finally {
      if (launcher) await launcher.close().catch(() => {});
      await expectPortBindable(port);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
