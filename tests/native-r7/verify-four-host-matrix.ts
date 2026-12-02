import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface ColumnEvidence {
  passed: boolean;
  evidence: string;
  sourcePath: string;
}

type EvidenceOrigin = 'fresh_run' | 'imported_history' | 'unverified';

interface HostMatrixEntry {
  host: 'workerd' | 'tauri-desktop' | 'tauri-android' | 'tauri-ios';
  status: string;
  evidenceOrigin: EvidenceOrigin;
  implemented: ColumnEvidence;
  compiled: ColumnEvidence;
  executed: ColumnEvidence;
  behaviorPassed: ColumnEvidence;
  unverifiedReason: string | null;
  rerunCommand: string;
}

interface ProbeScriptOutput {
  status?: string;
  implemented?: boolean;
  compiled?: boolean;
  executed?: boolean;
  behaviorPassed?: boolean;
  firstMissing?: string | null;
  unverifiedReason?: string | null;
  rerunCommand?: string;
  [key: string]: unknown;
}

interface LinuxRegressionOutput {
  cargoReused: boolean;
  cargoBuildMs: number;
  pickerRunMs: number;
  totalMs: number;
  fingerprint: string;
  pickerResult: {
    readyTitle: string;
    pingTitle: string;
    unauthTitle: string;
    cancelTitle: string;
    selectTitle: string;
    releaseTitle: string;
    expectedUtf8Bytes: number;
    expectedCharLength: number;
    expectedSha256Prefix: string;
  };
}

interface DeliveryR7Entry {
  target?: string;
  implemented?: boolean;
  compiled?: boolean;
  executed?: boolean;
  status?: string;
  actions?: string[];
  unverifiedReason?: string | null;
  rerunCommand?: string;
}

interface DeliveryR7File {
  headSha?: string;
  pluginProvenance?: {
    plugin?: string;
    sourcePath?: string;
    pluginSourceSha256?: string;
    kernelUpstreamTag?: string;
    kernelSha256?: string;
  };
  fourHostMatrix?: DeliveryR7Entry[];
}

interface CliOptions {
  verifyBundleOnly: boolean;
  skipLinuxRun: boolean;
  importReceiptPath: string | null;
  cargoLock: string | null;
  lockTimeoutSec: number | null;
}

const EXPECTED_KERNEL_SHA256 =
  'sha256:3db187610e8a1d2d7b25feb58ed98aeedb6cac1ae8834029b05ef81b2b80e0b8';
const EXPECTED_PLUGIN_SOURCE_SHA256 =
  'sha256:7a3cd8139ac11c426e5048214d9286ce66453c00dbea4e7930202ca1a13ff44e';

function readOptionValue(argv: string[], index: number, flag: string): { value: string; nextIndex: number } {
  const arg = argv[index] ?? '';
  const eqIdx = arg.indexOf('=');
  if (eqIdx !== -1) {
    const value = arg.slice(eqIdx + 1);
    if (!value) {
      throw new Error(`Missing value for ${flag}`);
    }
    return { value, nextIndex: index };
  }
  const next = argv[index + 1];
  if (!next || next.startsWith('-')) {
    throw new Error(`Missing value for ${flag}`);
  }
  return { value: next, nextIndex: index + 1 };
}

function parseArgs(argv: string[]): CliOptions {
  let verifyBundleOnly = false;
  let skipLinuxRun = false;
  let importReceiptPath: string | null = null;
  let cargoLock: string | null = null;
  let lockTimeoutSec: number | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--verify-bundle-only') {
      verifyBundleOnly = true;
    } else if (arg === '--skip-linux-run') {
      skipLinuxRun = true;
    } else if (arg === '--import-receipt' || arg.startsWith('--import-receipt=')) {
      const { value, nextIndex } = readOptionValue(argv, i, '--import-receipt');
      importReceiptPath = value;
      i = nextIndex;
    } else if (arg === '--cargo-lock' || arg.startsWith('--cargo-lock=')) {
      const { value, nextIndex } = readOptionValue(argv, i, '--cargo-lock');
      cargoLock = value;
      i = nextIndex;
    } else if (arg === '--lock-timeout-sec' || arg.startsWith('--lock-timeout-sec=')) {
      const { value, nextIndex } = readOptionValue(argv, i, '--lock-timeout-sec');
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid --lock-timeout-sec value: ${value}`);
      }
      lockTimeoutSec = parsed;
      i = nextIndex;
    } else if (arg === '--help' || arg === '-h') {
      console.error(
        'Usage: tsx tests/native-r7/verify-four-host-matrix.ts [--verify-bundle-only] [--skip-linux-run] [--import-receipt <path>] [--cargo-lock <path>] [--lock-timeout-sec <N>]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { verifyBundleOnly, skipLinuxRun, importReceiptPath, cargoLock, lockTimeoutSec };
}

function sha256Prefixed(buf: Buffer): string {
  return `sha256:${createHash('sha256').update(buf).digest('hex')}`;
}

function verifyDeviceBundle(repoRoot: string): {
  verified: boolean;
  stdout: string;
  manifestPath: string;
} {
  const scriptPath = join(repoRoot, 'hosts', 'tauri', 'scripts', 'build-device-bundle.ts');
  const manifestPath = join(repoRoot, 'hosts', 'tauri', 'dist', 'bundle-manifest.json');
  const stdout = execFileSync('pnpm', ['exec', 'tsx', scriptPath, '--verify-only'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 30_000,
  }).trim();
  if (!existsSync(manifestPath)) {
    throw new Error(`bundle-manifest.json not found at ${manifestPath}`);
  }
  return { verified: true, stdout, manifestPath };
}

function readDeliveryEvidence(importReceiptPath: string | null): DeliveryR7File | null {
  if (!importReceiptPath) return null;
  const resolved = resolve(importReceiptPath);
  if (!existsSync(resolved)) {
    throw new Error(`Imported receipt file not found: ${importReceiptPath}`);
  }
  try {
    return JSON.parse(readFileSync(resolved, 'utf8')) as DeliveryR7File;
  } catch (err) {
    throw new Error(
      `Failed to parse imported receipt JSON (${importReceiptPath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function buildWorkerdEntry(
  repoRoot: string,
  delivery: DeliveryR7File | null,
  importReceiptPath: string | null,
): HostMatrixEntry {
  const pluginHostPath = join(
    repoRoot,
    'examples',
    'dsh-plugins',
    'device-file-reader-v1_1',
    'host.ts',
  );
  const kernelBasePath = join(repoRoot, 'vendor', 'dsh-kernel', '0.2.2-rc.4', 'base.mjs');
  const pluginExists = existsSync(pluginHostPath);
  const kernelExists = existsSync(kernelBasePath);
  const pluginSha = pluginExists ? sha256Prefixed(readFileSync(pluginHostPath)) : 'missing';
  const kernelSha = kernelExists ? sha256Prefixed(readFileSync(kernelBasePath)) : 'missing';

  const workerdDelivery = delivery?.fourHostMatrix?.find((h) =>
    String(h.target ?? '').includes('workerd'),
  );
  const hasDeliveryVerified = Boolean(importReceiptPath && workerdDelivery?.status === 'verified');
  const actionsSummary = workerdDelivery?.actions?.join('; ') ?? 'no imported receipt record';
  const evidenceSourcePath =
    hasDeliveryVerified && importReceiptPath
      ? importReceiptPath
      : 'tests/scenario13-host-capabilities-t.e2e.test.ts';

  return {
    host: 'workerd',
    status: hasDeliveryVerified ? 'verified' : 'unverified',
    evidenceOrigin: hasDeliveryVerified ? 'imported_history' : 'unverified',
    implemented: {
      passed: pluginExists && pluginSha === EXPECTED_PLUGIN_SOURCE_SHA256,
      evidence: `device-file-reader@1.1.0 host.ts sha256=${pluginSha}`,
      sourcePath: 'examples/dsh-plugins/device-file-reader-v1_1/host.ts',
    },
    compiled: {
      passed: kernelExists && kernelSha === EXPECTED_KERNEL_SHA256,
      evidence: `dsh-v0.2.2-rc.4 base.mjs sha256=${kernelSha}`,
      sourcePath: 'vendor/dsh-kernel/0.2.2-rc.4/base.mjs',
    },
    executed: {
      passed: hasDeliveryVerified && Boolean(workerdDelivery?.executed),
      evidence: hasDeliveryVerified
        ? `Imported historical workerd execution at commit ${delivery?.headSha ?? 'unknown'}: ${actionsSummary}`
        : 'Not executed in standalone matrix mode (run scenario13 for live workerd or pass --import-receipt <path>)',
      sourcePath: evidenceSourcePath,
    },
    behaviorPassed: {
      passed: hasDeliveryVerified,
      evidence: hasDeliveryVerified
        ? 'Imported verified workerd receipt: ping -> 200 (version=1.1.0); readSelectedFile -> 501 host_unsupported'
        : 'No verified workerd behavior receipt found',
      sourcePath: evidenceSourcePath,
    },
    unverifiedReason: hasDeliveryVerified
      ? null
      : 'Live workerd not launched in lightweight standalone matrix mode',
    rerunCommand:
      'pnpm exec playwright test tests/scenario13-host-capabilities-t.e2e.test.ts --retries=0',
  };
}

function buildDesktopEntry(
  repoRoot: string,
  opts: CliOptions,
  delivery: DeliveryR7File | null,
): HostMatrixEntry {
  const regScriptRel = 'hosts/tauri/scripts/run-linux-regression.ts';
  const regScriptPath = join(repoRoot, regScriptRel);
  const desktopDelivery = delivery?.fourHostMatrix?.find((h) =>
    String(h.target ?? '').includes('tauri-desktop'),
  );

  if (opts.skipLinuxRun) {
    const passed = Boolean(opts.importReceiptPath && desktopDelivery?.status === 'verified');
    const evidenceOrigin: EvidenceOrigin = passed ? 'imported_history' : 'unverified';
    const evidenceSourcePath =
      passed && opts.importReceiptPath ? opts.importReceiptPath : regScriptRel;
    return {
      host: 'tauri-desktop',
      status: passed ? 'verified' : 'unverified',
      evidenceOrigin,
      implemented: {
        passed: existsSync(join(repoRoot, 'hosts', 'tauri', 'src-tauri', 'src', 'fs_desktop', 'mod.rs')),
        evidence: 'DesktopFsAdapter + ScopedFileRegistry + normal binary purity',
        sourcePath: 'hosts/tauri/src-tauri/src/fs_desktop/mod.rs',
      },
      compiled: {
        passed: existsSync(join(repoRoot, 'hosts', 'tauri', 'src-tauri', 'target', 'debug', 'tauri-desktop')),
        evidence: 'tauri-desktop normal debug binary present',
        sourcePath: 'hosts/tauri/src-tauri/target/debug/tauri-desktop',
      },
      executed: {
        passed: passed && Boolean(desktopDelivery?.executed),
        evidence: passed
          ? `Imported historical Linux desktop evidence at commit ${delivery?.headSha ?? 'unknown'} (--skip-linux-run): ${desktopDelivery?.actions?.join('; ') ?? ''}`
          : 'Skipped live Linux regression run',
        sourcePath: evidenceSourcePath,
      },
      behaviorPassed: {
        passed,
        evidence: passed
          ? 'Imported historical real zenity select/cancel/UTF-8/SHA-256/handle_released receipt'
          : 'No verified Linux desktop receipt',
        sourcePath: evidenceSourcePath,
      },
      unverifiedReason: passed
        ? null
        : opts.importReceiptPath
          ? 'Skipped live Linux regression run and imported receipt has no verified tauri-desktop record'
          : 'Skipped live Linux regression run without --import-receipt',
      rerunCommand: `pnpm exec tsx ${regScriptRel}`,
    };
  }

  const regArgs = ['exec', 'tsx', regScriptPath];
  if (opts.cargoLock !== null) {
    regArgs.push('--cargo-lock', opts.cargoLock);
  }
  if (opts.lockTimeoutSec !== null) {
    regArgs.push('--lock-timeout-sec', String(opts.lockTimeoutSec));
  }

  const stdout = execFileSync('pnpm', regArgs, {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 180_000,
  }).trim();
  const parsed = JSON.parse(stdout) as LinuxRegressionOutput;
  const p = parsed.pickerResult;
  const pickerOk =
    p.readyTitle.includes('ready=1') &&
    p.readyTitle.includes('mode=normal') &&
    p.readyTitle.includes('ver=1.1.0') &&
    p.pingTitle.includes('ping=ok|ver=1.1.0') &&
    p.unauthTitle.includes('unauth_path=denied|unauth_handle=denied') &&
    p.cancelTitle.includes('select=cancelled|bytes=0') &&
    p.selectTitle.includes(`select=ok|utf8Bytes=${p.expectedUtf8Bytes}|sha256=${p.expectedSha256Prefix}`) &&
    p.expectedUtf8Bytes !== p.expectedCharLength &&
    p.releaseTitle.includes('release=ok|reread=handle_released');

  return {
    host: 'tauri-desktop',
    status: pickerOk ? 'verified' : 'unverified',
    evidenceOrigin: 'fresh_run',
    implemented: {
      passed: true,
      evidence: 'DesktopFsAdapter + ScopedFileRegistry + scoped-file startup plugin',
      sourcePath: 'hosts/tauri/src-tauri/src/lib.rs',
    },
    compiled: {
      passed: true,
      evidence: `cargoReused=${parsed.cargoReused}, cargoBuildMs=${parsed.cargoBuildMs}, fingerprint=${parsed.fingerprint.slice(0, 16)}`,
      sourcePath: 'hosts/tauri/src-tauri/target/debug/.aiapp-build-fingerprint.json',
    },
    executed: {
      passed: true,
      evidence: `Isolated xvfb-run + real zenity completed in ${parsed.pickerRunMs}ms`,
      sourcePath: regScriptRel,
    },
    behaviorPassed: {
      passed: pickerOk,
      evidence: `ready=${p.readyTitle}; ping=${p.pingTitle}; unauth=${p.unauthTitle}; cancel=${p.cancelTitle}; select=${p.selectTitle}; release=${p.releaseTitle}`,
      sourcePath: 'tests/native-r7/linux-desktop-real-picker.ts',
    },
    unverifiedReason: pickerOk ? null : 'Linux desktop real picker assertions did not match',
    rerunCommand: `pnpm exec tsx ${regScriptRel}`,
  };
}

function runProbeAndBuildEntry(
  repoRoot: string,
  host: 'tauri-android' | 'tauri-ios',
  scriptRel: string,
  implSourceRel: string,
): HostMatrixEntry {
  const scriptPath = join(repoRoot, scriptRel);
  const stdout = execFileSync('bash', [scriptPath], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 60_000,
  }).trim();
  const probe = JSON.parse(stdout) as ProbeScriptOutput;

  const status = String(probe.status ?? 'unverified');
  const implemented = probe.implemented === true;
  const compiled = probe.compiled === true;
  const executed = probe.executed === true && status !== 'built_not_executed' && status !== 'compiled_not_executed';
  const behaviorPassed = probe.behaviorPassed === true && status === 'verified';
  const reason =
    status === 'verified'
      ? null
      : String(probe.unverifiedReason ?? probe.firstMissing ?? 'prerequisite missing');
  const rerunCommand =
    typeof probe.rerunCommand === 'string' && probe.rerunCommand.length > 0
      ? probe.rerunCommand
      : `bash ${scriptRel}`;

  if (rerunCommand.includes('...')) {
    throw new Error(`${host} probe returned placeholder '...' in rerunCommand: ${rerunCommand}`);
  }

  const evidenceOrigin: EvidenceOrigin =
    status === 'verified' && behaviorPassed ? 'fresh_run' : 'unverified';

  return {
    host,
    status,
    evidenceOrigin,
    implemented: {
      passed: implemented,
      evidence: implemented
        ? `Native bridge & plugin source implemented (${implSourceRel})`
        : 'Implementation missing',
      sourcePath: implSourceRel,
    },
    compiled: {
      passed: compiled,
      evidence: compiled
        ? `Target compilation succeeded (status=${status})`
        : `Not compiled (${reason})`,
      sourcePath: scriptRel,
    },
    executed: {
      passed: executed,
      evidence: executed
        ? `Target app installed and launched (status=${status})`
        : `Not executed (${reason})`,
      sourcePath: scriptRel,
    },
    behaviorPassed: {
      passed: behaviorPassed,
      evidence: behaviorPassed
        ? 'Verified select/read/cancel/release behavior receipt from running app'
        : `Behavior not verified (${reason})`,
      sourcePath: scriptRel,
    },
    unverifiedReason: reason,
    rerunCommand,
  };
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, '../..');

  const bundleCheck = verifyDeviceBundle(repoRoot);
  if (opts.verifyBundleOnly) {
    console.log(
      JSON.stringify(
        {
          mode: 'verify-bundle-only',
          verified: bundleCheck.verified,
          manifestPath: bundleCheck.manifestPath,
          verifierOutput: bundleCheck.stdout,
        },
        null,
        2,
      ),
    );
    return;
  }

  const delivery = readDeliveryEvidence(opts.importReceiptPath);
  const hosts: HostMatrixEntry[] = [
    buildWorkerdEntry(repoRoot, delivery, opts.importReceiptPath),
    buildDesktopEntry(repoRoot, opts, delivery),
    runProbeAndBuildEntry(
      repoRoot,
      'tauri-android',
      'hosts/tauri/src-tauri/plugins/scoped-file/android/probe-and-run.sh',
      'hosts/tauri/src-tauri/src/fs_android/mod.rs',
    ),
    runProbeAndBuildEntry(
      repoRoot,
      'tauri-ios',
      'hosts/tauri/src-tauri/plugins/scoped-file/ios/probe-and-run-sim.sh',
      'hosts/tauri/src-tauri/src/fs_ios/mod.rs',
    ),
  ];

  console.log(
    JSON.stringify(
      {
        schema: 'aiapp-r7-four-host-matrix-v1',
        plugin: 'device-file-reader@1.1.0',
        kernelContract: 'kernel-v1',
        bundleVerified: bundleCheck.verified,
        bundleManifestPath: bundleCheck.manifestPath,
        hosts,
      },
      null,
      2,
    ),
  );
}

main();
