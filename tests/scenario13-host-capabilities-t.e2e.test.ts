/**
 * Black-box acceptance, round 7 — scenario 13:
 * Same plugin source (`device-file-reader@1.1.0`) across 4 hosts:
 * 1. Normal binary & bundle purity check (zero test-harness commands/env backdoors, zero cloud-private exports).
 * 2. `workerd` (Cloudflare Workers via real DSH kernel 0.2.2-rc.4): `ping` succeeds (`1.1.0`), `readSelectedFile` returns HTTP 501 `host_unsupported`.
 * 3. `Tauri desktop` (Linux WebKitGTK normal binary in isolated `xvfb-run -a`): silent ready -> `Alt+P` ping -> `Alt+U` unauth denial -> `Alt+S` real `zenity` cancel (`Escape`) -> `Alt+S` real `zenity` select (`Ctrl+L`) with Chinese+emoji UTF-8 byte count & SHA-256 prefix -> `Alt+R` handle release & `handle_released` reread check.
 * 4. `Tauri Android` & `Tauri iOS`: dynamically invoke `probe-and-run.sh` and `probe-and-run-sim.sh` and emit structured 4-host matrix.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

import { digestOfBytes, loadCrossAppControl, loadCrossAppLauncher, repoRoot } from './helpers/crossApp.js';
import { loadBuildModule, loadKernelAdminModule } from './helpers/modules.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';
import { runLinuxDesktopRealPickerTest } from './native-r7/linux-desktop-real-picker.js';

const EXPECTED_DSH_SHA256 =
  'sha256:3db187610e8a1d2d7b25feb58ed98aeedb6cac1ae8834029b05ef81b2b80e0b8';
// R7 truth-in-observation fix: the wire's runtimeArtifactSha256 is the digest of the
// bytes actually handed to env.LOADER.get (the workerd execution target), not the
// upstream distilled artifact; the upstream digest stays observable as
// sourceArtifactSha256 whenever the deterministic transform was applied.
const EXPECTED_DSH_WORKERD_SHA256 =
  'sha256:fb43d3e430eab36164b1620931dd05000c09055c02f3a64499d6cab0028e8e1a';

const FORBIDDEN_BINARY_AND_BUNDLE_TOKENS = [
  'select_test_file',
  'report_verification_result',
  'AIAPP_TAURI_TEST_FILE',
  'AIAPP_TAURI_SELECT_CANCEL',
  'AIAPP_TAURI_REPORT_PATH',
  'AIAPP_TAURI_AUTO_EXIT',
  'hello-provider',
  'dsh-host',
] as const;

interface ProbeScriptOutput {
  status?: string;
  implemented?: boolean;
  compiled?: boolean;
  executed?: boolean;
  firstMissing?: string | null;
  unverifiedReason?: string | null;
  missingRequirements?: string[];
  rerunCommand?: string;
  [key: string]: unknown;
}

function runProbeScript(scriptPath: string): ProbeScriptOutput {
  expect(existsSync(scriptPath)).toBe(true);
  const stdout = execFileSync('bash', [scriptPath], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 30_000,
  }).trim();
  const parsed = JSON.parse(stdout) as ProbeScriptOutput;
  expect(typeof parsed).toBe('object');
  expect(parsed).not.toBeNull();
  if (typeof parsed.rerunCommand === 'string') {
    expect(parsed.rerunCommand.includes('...')).toBe(false);
  }
  return parsed;
}

test.describe('场景十三：同源 device-file-reader@1.1.0 跨宿主能力对照（正常包纯净 + workerd 501 + Tauri 真实选择器 + Android/iOS 动态探测）', () => {
  test.describe.configure({ mode: 'serial' });

  test('13.1 默认正常包纯净校验、workerd 501、Tauri Linux 隔离 Xvfb 真实 zenity 选择器、Android/iOS 动态探测矩阵', async () => {
    const port = await pickPort();
    const root = mkdtempSync(join(tmpdir(), 'aiapp-s13-r7-'));
    const workDir = join(root, 'work');
    mkdirSync(workDir, { recursive: true });
    const dbPath = join(root, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${port}`;
    const appJsonPath = join(root, 'device-file-reader-v1_1.app.json');

    const srcAppJson = JSON.parse(
      readFileSync(join(repoRoot, 'examples', 'dsh-plugins', 'device-file-reader-v1_1', 'app.json'), 'utf8'),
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
      // 0. 默认正常包纯净校验（二进制 + bundle-manifest.json）
      // ---------------------------------------------------------------------
      const tauriBin = join(repoRoot, 'hosts', 'tauri', 'src-tauri', 'target', 'debug', 'tauri-desktop');
      expect(existsSync(tauriBin)).toBe(true);

      const binaryAscii = readFileSync(tauriBin).toString('latin1');
      for (const forbidden of FORBIDDEN_BINARY_AND_BUNDLE_TOKENS) {
        expect(binaryAscii.includes(forbidden)).toBe(false);
      }

      const manifestPath = join(repoRoot, 'hosts', 'tauri', 'dist', 'bundle-manifest.json');
      expect(existsSync(manifestPath)).toBe(true);
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        buildMode?: string;
        pluginId?: string;
        pluginVersion?: string;
        purityCheck?: { clean?: boolean; forbiddenSymbolsFound?: unknown[] };
        files?: Record<string, { sha256?: string; bytes?: number }>;
      };
      expect(manifest.buildMode).toBe('normal');
      expect(manifest.pluginId).toBe('device-file-reader');
      expect(manifest.pluginVersion).toBe('1.1.0');
      expect(manifest.purityCheck?.clean).toBe(true);
      expect(manifest.purityCheck?.forbiddenSymbolsFound).toEqual([]);

      for (const relFile of Object.keys(manifest.files ?? {})) {
        if (relFile === 'dsh-kernel-base.js') continue; // verified by exact SHA-256 below
        const fileContent = readFileSync(join(repoRoot, 'hosts', 'tauri', 'dist', relFile), 'utf8');
        for (const forbidden of FORBIDDEN_BINARY_AND_BUNDLE_TOKENS) {
          expect(fileContent.includes(forbidden)).toBe(false);
        }
      }

      const tauriKernelBytes = readFileSync(join(repoRoot, 'hosts', 'tauri', 'dist', 'dsh-kernel-base.js'));
      expect(digestOfBytes(tauriKernelBytes)).toBe(EXPECTED_DSH_SHA256);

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

      const pluginDir = join(repoRoot, 'examples', 'dsh-plugins', 'device-file-reader-v1_1');
      await buildApp({
        appJsonPath,
        workDir,
        pluginDirs: { 'device-file-reader': pluginDir },
        dshKernelBase,
      });
      initHello({ dbPath, workDir, allowedOrigins: [origin] });

      launcher = await launchDev({ dbPath, workDir, ports: [port] });

      const pingResp = await fetch(`${origin}/host/ping`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(pingResp.status).toBe(200);
      const pingJson = (await pingResp.json()) as Record<string, unknown>;
      expect(pingJson['ok']).toBe(true);
      expect(pingJson['plugin']).toBe('device-file-reader');
      expect(pingJson['version']).toBe('1.1.0');
      const dshMeta = pingJson['dshKernel'] as Record<string, unknown> | undefined;
      expect(dshMeta?.['upstreamTag']).toBe('dsh-v0.2.2-rc.4');
      expect(dshMeta?.['runtimeArtifactSha256']).toBe(EXPECTED_DSH_WORKERD_SHA256);
      expect(dshMeta?.['transformedForWorkerd']).toBe(true);
      expect(dshMeta?.['sourceArtifactSha256']).toBe(EXPECTED_DSH_SHA256);
      expect(dshMeta?.['loaderActive']).toBe(true);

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
      // 宿主 2: Tauri Linux Desktop (隔离 xvfb-run + 真实 zenity 选择器)
      // ---------------------------------------------------------------------
      const tempFilePath = join(root, 'r7-utf8-sample.txt');
      const expectedContent = `你好世界🌍-aiapp-r7-${randomBytes(8).toString('hex')}\n`;
      expect(Buffer.byteLength(expectedContent, 'utf8')).toBeGreaterThan(expectedContent.length);
      writeFileSync(tempFilePath, expectedContent, 'utf8');

      const desktopResult = await runLinuxDesktopRealPickerTest({
        tauriBin,
        tempFilePath,
        expectedContent,
      });

      expect(desktopResult.readyTitle).toContain('ready=1');
      expect(desktopResult.readyTitle).toContain('mode=normal');
      expect(desktopResult.readyTitle).toContain('ver=1.1.0');
      expect(desktopResult.pingTitle).toContain('ping=ok|ver=1.1.0');
      expect(desktopResult.unauthTitle).toContain('unauth_path=denied|unauth_handle=denied');
      expect(desktopResult.cancelTitle).toContain('select=cancelled|bytes=0');
      expect(desktopResult.selectTitle).toContain(
        `select=ok|utf8Bytes=${desktopResult.expectedUtf8Bytes}|sha256=${desktopResult.expectedSha256Prefix}`,
      );
      expect(desktopResult.expectedUtf8Bytes).not.toBe(desktopResult.expectedCharLength);
      expect(desktopResult.releaseTitle).toContain('release=ok|reread=handle_released');

      // ---------------------------------------------------------------------
      // 宿主 3 & 4: Android & iOS（动态调用探测脚本，绝不硬编码）
      // ---------------------------------------------------------------------
      const androidProbe = runProbeScript(
        join(repoRoot, 'hosts', 'tauri', 'src-tauri', 'plugins', 'scoped-file', 'android', 'probe-and-run.sh'),
      );
      const iosProbe = runProbeScript(
        join(repoRoot, 'hosts', 'tauri', 'src-tauri', 'plugins', 'scoped-file', 'ios', 'probe-and-run-sim.sh'),
      );

      const androidStatus = String(androidProbe.status ?? 'unverified');
      const iosStatus = String(iosProbe.status ?? 'unverified');

      const matrix = {
        plugin: 'device-file-reader@1.1.0',
        dshKernel: {
          upstreamTag: 'dsh-v0.2.2-rc.4',
          // Diagnostic print distinguishes the two digest domains explicitly:
          // upstream distilled base vs workerd execution target. The wire's
          // runtimeArtifactSha256 equals workerdExecutionSha256 (see :167).
          baseArtifactSha256: EXPECTED_DSH_SHA256,
          workerdExecutionSha256: EXPECTED_DSH_WORKERD_SHA256,
        },
        hosts: [
          {
            host: 'cloudflare-workers (workerd)',
            status: 'verified',
            implemented: true,
            compiled: true,
            executed: true,
            unverifiedReason: null,
            rerunCommand:
              'pnpm exec playwright test tests/scenario13-host-capabilities-t.e2e.test.ts --retries=0',
          },
          {
            host: 'tauri-desktop (Linux WebKitGTK + real zenity picker)',
            status: 'verified',
            implemented: true,
            compiled: true,
            executed: true,
            unverifiedReason: null,
            rerunCommand:
              'pnpm exec playwright test tests/scenario13-host-capabilities-t.e2e.test.ts --retries=0',
          },
          {
            host: 'tauri-android',
            status: androidStatus,
            implemented: androidProbe.implemented ?? true,
            compiled: androidProbe.compiled ?? (androidStatus === 'verified'),
            executed: androidProbe.executed ?? (androidStatus === 'verified'),
            unverifiedReason:
              androidStatus === 'verified'
                ? null
                : (androidProbe.unverifiedReason ??
                  androidProbe.firstMissing ??
                  (Array.isArray(androidProbe.missingRequirements)
                    ? androidProbe.missingRequirements.join('; ')
                    : 'android environment requirement missing')),
            rerunCommand:
              typeof androidProbe.rerunCommand === 'string' && androidProbe.rerunCommand.length > 0
                ? androidProbe.rerunCommand
                : 'bash hosts/tauri/src-tauri/plugins/scoped-file/android/probe-and-run.sh',
            probe: androidProbe,
          },
          {
            host: 'tauri-ios',
            status: iosStatus,
            implemented: iosProbe.implemented ?? true,
            compiled: iosProbe.compiled ?? (iosStatus === 'verified'),
            executed: iosProbe.executed ?? (iosStatus === 'verified'),
            unverifiedReason:
              iosStatus === 'verified'
                ? null
                : (iosProbe.unverifiedReason ??
                  iosProbe.firstMissing ??
                  (Array.isArray(iosProbe.missingRequirements)
                    ? iosProbe.missingRequirements.join('; ')
                    : 'iOS / macOS Simulator requirement missing')),
            rerunCommand:
              typeof iosProbe.rerunCommand === 'string' && iosProbe.rerunCommand.length > 0
                ? iosProbe.rerunCommand
                : 'bash hosts/tauri/src-tauri/plugins/scoped-file/ios/probe-and-run-sim.sh',
            probe: iosProbe,
          },
        ],
      };

      for (const h of matrix.hosts) {
        expect(typeof h.implemented).toBe('boolean');
        expect(typeof h.compiled).toBe('boolean');
        expect(typeof h.executed).toBe('boolean');
        expect(h.rerunCommand.includes('...')).toBe(false);
      }

      console.log(`[Scenario 13 4-Host Matrix] ${JSON.stringify(matrix)}`);
    } finally {
      if (launcher) await launcher.close().catch(() => {});
      await expectPortBindable(port);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
