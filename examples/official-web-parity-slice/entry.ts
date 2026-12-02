/**
 * Parity-slice consumer entry contract for `examples/official-web-parity-slice`.
 *
 * Drives the real `aiapp-core` CLIs (`prepare-parity-slice.ts`, `scripts/build.ts`,
 * `scripts/kernel-admin.ts`, `scripts/db-init.ts`) and read-only `launchDev`
 * (`src/launcher/index.ts`) in an isolated temp dir on an ephemeral loopback port.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { launchDev, type LaunchResult } from '../../src/launcher/index.js';

const PARITY_SLICE_DIR = dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = resolve(PARITY_SLICE_DIR, '..');
const REPO_ROOT = resolve(EXAMPLES_DIR, '..');

export const PARITY_SLICE_ROOT_DIR = PARITY_SLICE_DIR;
export const PARITY_SLICE_APP_JSON = join(PARITY_SLICE_DIR, 'app.json');
export const PARITY_SLICE_ORIGINS_JSON = join(PARITY_SLICE_DIR, 'origins.json');
export const PARITY_SLICE_SHELL_DIR = join(PARITY_SLICE_DIR, 'shell');
export const PARITY_SLICE_PLUGIN_DIR = join(PARITY_SLICE_DIR, 'plugin');
export const PARITY_SLICE_HOST_DIR = join(EXAMPLES_DIR, 'dsh-official-composer', 'action');
export const PARITY_SLICE_PREPARE_SCRIPT = join(PARITY_SLICE_DIR, 'prepare-parity-slice.ts');

export const PARITY_SLICE_DSH_KERNEL_VERSION = '0.2.2-rc.4';
export const PARITY_SLICE_MAIN_VIEW_ID = 'parity-slice-main';
export const PARITY_SLICE_ON_DEMAND_VIEW_ID = 'parity-slice-on-demand';

export interface ParitySliceCliStepResult {
  readonly stage: 'prepare-upstream' | 'build' | 'prepare' | 'init';
  readonly command: readonly string[];
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export class ParitySlicePipelineError extends Error {
  readonly stage: ParitySliceCliStepResult['stage'];
  readonly command: readonly string[];
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;

  constructor(step: ParitySliceCliStepResult) {
    const summary = step.stderr.trim() || step.stdout.trim() || `exit ${step.exitCode}`;
    super(`parity-slice ${step.stage} failed (exit ${step.exitCode}): ${summary}`);
    this.name = 'ParitySlicePipelineError';
    this.stage = step.stage;
    this.command = step.command;
    this.exitCode = step.exitCode;
    this.stdout = step.stdout;
    this.stderr = step.stderr;
  }
}

export interface ParitySliceViewManifestItem {
  readonly id: string;
  readonly label: string;
  readonly url: string;
}

export interface ParitySliceViewManifest {
  readonly default: string;
  readonly items: readonly ParitySliceViewManifestItem[];
}

export interface LaunchedParitySlice {
  readonly rootDir: string;
  readonly workDir: string;
  readonly dbPath: string;
  readonly appJsonPath: string;
  readonly originsJsonPath: string;
  readonly origin: string;
  readonly port: number;
  readonly releaseId: string;
  readonly clientAssetPath: string;
  readonly viewManifest: ParitySliceViewManifest;
  readonly mainViewAssetPath: string;
  readonly onDemandViewAssetPath: string;
  readonly cliSteps: readonly ParitySliceCliStepResult[];
  readonly launched: LaunchResult;
  readonly close: () => Promise<void>;
}

function runRepoTsxCli(
  stage: ParitySliceCliStepResult['stage'],
  scriptArgs: readonly string[],
): ParitySliceCliStepResult {
  const command = [process.execPath, '--import', 'tsx', ...scriptArgs];
  const proc = spawnSync(command[0]!, command.slice(1), {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const result: ParitySliceCliStepResult = {
    stage,
    command,
    exitCode: proc.status ?? 1,
    stdout: proc.stdout ?? '',
    stderr: proc.stderr ?? '',
  };
  if (proc.error !== undefined) {
    throw new ParitySlicePipelineError({
      ...result,
      stderr: result.stderr || proc.error.message,
    });
  }
  if (result.exitCode !== 0) {
    throw new ParitySlicePipelineError(result);
  }
  return result;
}

async function pickLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.once('error', rejectPort);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address() as AddressInfo | null;
      const picked = address?.port ?? 0;
      probe.close(() => {
        if (picked > 0) {
          resolvePort(picked);
        } else {
          rejectPort(new Error('Failed to pick ephemeral loopback port'));
        }
      });
    });
  });
}

function extractReleaseIdFromBuildStdout(stdout: string): string | null {
  const match = /^\s*releaseId:\s*(sha256:[0-9a-f]{64})\s*$/m.exec(stdout);
  return match?.[1] ?? null;
}

function parseAssembledHtmlAssets(html: string): {
  clientAssetPath: string;
  viewManifest: ParitySliceViewManifest;
  mainViewAssetPath: string;
  onDemandViewAssetPath: string;
} {
  const clientMatch = /<script\s+type="module"\s+src="(\/assets\/[0-9a-f]{64}\.js)"\s*><\/script>/i.exec(
    html,
  );
  if (!clientMatch?.[1]) {
    throw new Error('Assembled index.html is missing kernel-injected client module script (/assets/<hex>.js)');
  }

  const viewsMatch = /<script\s+id="aiapp-views"\s+type="application\/json">([\s\S]*?)<\/script>/i.exec(
    html,
  );
  if (!viewsMatch?.[1]) {
    throw new Error('Assembled index.html is missing kernel-injected <script id="aiapp-views"> manifest');
  }

  const parsed = JSON.parse(viewsMatch[1]) as Partial<ParitySliceViewManifest>;
  if (typeof parsed.default !== 'string' || !Array.isArray(parsed.items) || parsed.items.length === 0) {
    throw new Error(`Malformed #aiapp-views manifest in assembled index.html: ${viewsMatch[1]}`);
  }

  const mainItem = parsed.items.find((item) => item?.id === PARITY_SLICE_MAIN_VIEW_ID);
  if (!mainItem?.url) {
    throw new Error(`Missing "${PARITY_SLICE_MAIN_VIEW_ID}" URL in #aiapp-views manifest: ${viewsMatch[1]}`);
  }

  const onDemandItem = parsed.items.find((item) => item?.id === PARITY_SLICE_ON_DEMAND_VIEW_ID);
  if (!onDemandItem?.url) {
    throw new Error(`Missing "${PARITY_SLICE_ON_DEMAND_VIEW_ID}" URL in #aiapp-views manifest: ${viewsMatch[1]}`);
  }

  return {
    clientAssetPath: clientMatch[1],
    viewManifest: {
      default: parsed.default,
      items: parsed.items,
    },
    mainViewAssetPath: mainItem.url,
    onDemandViewAssetPath: onDemandItem.url,
  };
}

/**
 * Build, prepare, initialize, and launch `examples/official-web-parity-slice`
 * in an isolated temp dir on an ephemeral loopback port.
 */
export async function launchParitySlice(options?: {
  port?: number;
  tempPrefix?: string;
}): Promise<LaunchedParitySlice> {
  const rootDir = mkdtempSync(join(tmpdir(), options?.tempPrefix ?? 'aiapp-parity-slice-'));
  const workDir = join(rootDir, 'work');
  const dbPath = join(workDir, 'db.sqlite');
  const appJsonPath = join(rootDir, 'app.resolved.json');
  const originsJsonPath = join(rootDir, 'origins.json');
  let launched: LaunchResult | undefined;

  try {
    mkdirSync(workDir, { recursive: true });
    const port = options?.port ?? (await pickLoopbackPort());
    const origin = `http://127.0.0.1:${port}`;

    const baseApp = JSON.parse(readFileSync(PARITY_SLICE_APP_JSON, 'utf8')) as Record<
      string,
      unknown
    >;
    writeFileSync(
      appJsonPath,
      `${JSON.stringify({ ...baseApp, domains: [origin] }, null, 2)}\n`,
      'utf8',
    );
    writeFileSync(
      originsJsonPath,
      `${JSON.stringify({ allowedOrigins: [origin] }, null, 2)}\n`,
      'utf8',
    );

    const prepareUpstreamStep = runRepoTsxCli('prepare-upstream', [
      'examples/official-web-parity-slice/prepare-parity-slice.ts',
    ]);
    const buildStep = runRepoTsxCli('build', [
      'scripts/build.ts',
      appJsonPath,
      workDir,
      '--plugin',
      `parity-slice-shell=${PARITY_SLICE_SHELL_DIR}`,
      '--plugin',
      `parity-slice-official-shortcuts=${PARITY_SLICE_PLUGIN_DIR}`,
      '--plugin',
      `dsh-official-composer-host=${PARITY_SLICE_HOST_DIR}`,
    ]);
    const prepareStep = runRepoTsxCli('prepare', [
      'scripts/kernel-admin.ts',
      dbPath,
      workDir,
      'prepare',
      '--version',
      PARITY_SLICE_DSH_KERNEL_VERSION,
    ]);
    const initStep = runRepoTsxCli('init', [
      'scripts/db-init.ts',
      dbPath,
      workDir,
      '--origins',
      originsJsonPath,
    ]);

    launched = await launchDev({
      dbPath,
      workDir,
      ports: [port],
    });

    const res = await fetch(`${origin}/`);
    if (res.status !== 200) {
      throw new Error(`GET ${origin}/ returned HTTP ${res.status} after launchDev`);
    }
    const headerReleaseId = res.headers.get('x-aiapp-release');
    const buildReleaseId = extractReleaseIdFromBuildStdout(buildStep.stdout);
    const releaseId = headerReleaseId ?? buildReleaseId;
    if (!releaseId) {
      throw new Error('Could not determine releaseId from x-aiapp-release header or build output');
    }
    if (headerReleaseId !== null && buildReleaseId !== null && headerReleaseId !== buildReleaseId) {
      throw new Error(
        `releaseId mismatch: build produced ${buildReleaseId}, runtime served ${headerReleaseId}`,
      );
    }

    const html = await res.text();
    const assets = parseAssembledHtmlAssets(html);

    let closed = false;
    return {
      rootDir,
      workDir,
      dbPath,
      appJsonPath,
      originsJsonPath,
      origin,
      port,
      releaseId,
      clientAssetPath: assets.clientAssetPath,
      viewManifest: assets.viewManifest,
      mainViewAssetPath: assets.mainViewAssetPath,
      onDemandViewAssetPath: assets.onDemandViewAssetPath,
      cliSteps: [prepareUpstreamStep, buildStep, prepareStep, initStep],
      launched,
      close: async () => {
        if (closed) return;
        closed = true;
        try {
          await launched?.close();
        } finally {
          rmSync(rootDir, { recursive: true, force: true });
        }
      },
    };
  } catch (err) {
    if (launched !== undefined) {
      await launched.close().catch(() => {});
    }
    rmSync(rootDir, { recursive: true, force: true });
    throw err;
  }
}
