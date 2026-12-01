/**
 * Standard consumer entry contract for `examples/official-web-profile/standard-consumer`.
 *
 * Designed for normal authors, Z36 acceptance tests, and Z37 retry tests:
 * - Drives ONLY the real `aiapp-core` CLIs (`scripts/build.ts`,
 *   `scripts/kernel-admin.ts`, `scripts/db-init.ts`) and read-only `launchDev`
 *   (`src/launcher/index.ts`, the exact runtime `scripts/dev.ts` runs).
 * - Never starts a custom HTTP server, never uses bare `services` shortcuts,
 *   and never adds routes or global APIs.
 * - Browser-delivered assets (`/assets/<hex>.js`) are publicly transferred
 *   client code (not closed-source).
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { launchDev, type LaunchResult } from '../../../src/launcher/index.js';

const CONSUMER_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_PROFILE_DIR = resolve(CONSUMER_DIR, '..');
const EXAMPLES_DIR = resolve(WEB_PROFILE_DIR, '..');
const REPO_ROOT = resolve(EXAMPLES_DIR, '..');

export const STANDARD_CONSUMER_DIR = CONSUMER_DIR;
export const STANDARD_CONSUMER_APP_JSON = join(CONSUMER_DIR, 'app.json');
export const STANDARD_CONSUMER_ORIGINS_JSON = join(CONSUMER_DIR, 'origins.json');
export const STANDARD_CONSUMER_INVENTORY_SUMMARY_JSON = join(
  CONSUMER_DIR,
  'public-inventory-summary.json',
);
export const STANDARD_CONSUMER_INVENTORY_PLUGIN_DIR = join(CONSUMER_DIR, 'plugin');
export const STANDARD_CONSUMER_ADAPTER_PLUGIN_DIR = join(WEB_PROFILE_DIR, 'adapter');
export const STANDARD_CONSUMER_HOST_PLUGIN_DIR = join(
  EXAMPLES_DIR,
  'dsh-official-composer',
  'action',
);

export const STANDARD_CONSUMER_DSH_KERNEL_VERSION = '0.2.2-rc.4';
export const STANDARD_CONSUMER_HOST_ENDPOINT = '/host/analyzeComposerDraft';
export const STANDARD_CONSUMER_DEFAULT_VIEW_ID = 'web-profile';
export const STANDARD_CONSUMER_INVENTORY_VIEW_ID = 'inventory-summary';

export const STANDARD_CONSUMER_PLUGIN_DIRS: Readonly<Record<string, string>> = Object.freeze({
  'official-web-profile-adapter': STANDARD_CONSUMER_ADAPTER_PLUGIN_DIR,
  'web-profile-standard-consumer-inventory': STANDARD_CONSUMER_INVENTORY_PLUGIN_DIR,
  'dsh-official-composer-host': STANDARD_CONSUMER_HOST_PLUGIN_DIR,
});

export interface CliStepResult {
  readonly stage: 'build' | 'prepare' | 'init';
  readonly command: readonly string[];
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export class StandardConsumerPipelineError extends Error {
  readonly stage: CliStepResult['stage'];
  readonly command: readonly string[];
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;

  constructor(step: CliStepResult) {
    const summary = step.stderr.trim() || step.stdout.trim() || `exit ${step.exitCode}`;
    super(
      `standard-consumer ${step.stage} failed (exit ${step.exitCode}): ${summary}`,
    );
    this.name = 'StandardConsumerPipelineError';
    this.stage = step.stage;
    this.command = step.command;
    this.exitCode = step.exitCode;
    this.stdout = step.stdout;
    this.stderr = step.stderr;
  }
}

export interface StandardConsumerViewManifestItem {
  readonly id: string;
  readonly label: string;
  readonly url: string;
}

export interface StandardConsumerViewManifest {
  readonly default: string;
  readonly items: readonly StandardConsumerViewManifestItem[];
}

export interface LaunchedStandardConsumer {
  readonly rootDir: string;
  readonly workDir: string;
  readonly dbPath: string;
  readonly appJsonPath: string;
  readonly originsJsonPath: string;
  readonly origin: string;
  readonly port: number;
  readonly releaseId: string;
  readonly clientAssetPath: string;
  readonly viewManifest: StandardConsumerViewManifest;
  readonly defaultViewAssetPath: string;
  readonly inventoryViewAssetPath: string | null;
  readonly cliSteps: readonly CliStepResult[];
  readonly launched: LaunchResult;
  readonly close: () => Promise<void>;
}

export function buildStandardConsumerCliArgs(params: {
  appJsonPath: string;
  workDir: string;
  dbPath: string;
  originsJsonPath: string;
  port?: number;
}): {
  readonly build: readonly string[];
  readonly prepare: readonly string[];
  readonly init: readonly string[];
  readonly launch: readonly string[];
} {
  return {
    build: [
      'scripts/build.ts',
      params.appJsonPath,
      params.workDir,
      '--plugin',
      `official-web-profile-adapter=${STANDARD_CONSUMER_ADAPTER_PLUGIN_DIR}`,
      '--plugin',
      `web-profile-standard-consumer-inventory=${STANDARD_CONSUMER_INVENTORY_PLUGIN_DIR}`,
      '--plugin',
      `dsh-official-composer-host=${STANDARD_CONSUMER_HOST_PLUGIN_DIR}`,
    ],
    prepare: [
      'scripts/kernel-admin.ts',
      params.dbPath,
      params.workDir,
      'prepare',
      '--version',
      STANDARD_CONSUMER_DSH_KERNEL_VERSION,
    ],
    init: [
      'scripts/db-init.ts',
      params.dbPath,
      params.workDir,
      '--origins',
      params.originsJsonPath,
    ],
    launch: [
      'scripts/dev.ts',
      params.dbPath,
      params.workDir,
      ...(params.port !== undefined ? ['--port', String(params.port)] : []),
    ],
  };
}

export function runRepoTsxCli(
  stage: CliStepResult['stage'],
  scriptArgs: readonly string[],
): CliStepResult {
  const command = [process.execPath, '--import', 'tsx', ...scriptArgs];
  const proc = spawnSync(command[0]!, command.slice(1), {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const result: CliStepResult = {
    stage,
    command,
    exitCode: proc.status ?? 1,
    stdout: proc.stdout ?? '',
    stderr: proc.stderr ?? '',
  };
  if (proc.error !== undefined) {
    throw new StandardConsumerPipelineError({
      ...result,
      stderr: result.stderr || proc.error.message,
    });
  }
  if (result.exitCode !== 0) {
    throw new StandardConsumerPipelineError(result);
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
  viewManifest: StandardConsumerViewManifest;
  defaultViewAssetPath: string;
  inventoryViewAssetPath: string | null;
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

  const parsed = JSON.parse(viewsMatch[1]) as Partial<StandardConsumerViewManifest>;
  if (typeof parsed.default !== 'string' || !Array.isArray(parsed.items) || parsed.items.length === 0) {
    throw new Error(`Malformed #aiapp-views manifest in assembled index.html: ${viewsMatch[1]}`);
  }

  const defaultItem =
    parsed.items.find((item) => item?.id === parsed.default) ?? parsed.items[0];
  if (!defaultItem?.url) {
    throw new Error(`Missing default view URL in #aiapp-views manifest: ${viewsMatch[1]}`);
  }

  const inventoryItem = parsed.items.find(
    (item) => item?.id === STANDARD_CONSUMER_INVENTORY_VIEW_ID,
  );

  return {
    clientAssetPath: clientMatch[1],
    viewManifest: {
      default: parsed.default,
      items: parsed.items,
    },
    defaultViewAssetPath: defaultItem.url,
    inventoryViewAssetPath: inventoryItem?.url ?? null,
  };
}

/**
 * Run the shortest standard author chain (`build -> prepare -> init -> launch`)
 * for `examples/official-web-profile/standard-consumer` in an isolated temp dir
 * on an ephemeral loopback port.
 */
export async function launchStandardWebProfileConsumer(options?: {
  port?: number;
  tempPrefix?: string;
}): Promise<LaunchedStandardConsumer> {
  const rootDir = mkdtempSync(join(tmpdir(), options?.tempPrefix ?? 'aiapp-wp-std-'));
  const workDir = join(rootDir, 'work');
  const dbPath = join(workDir, 'db.sqlite');
  const appJsonPath = join(rootDir, 'app.resolved.json');
  const originsJsonPath = join(rootDir, 'origins.json');
  let launched: LaunchResult | undefined;

  try {
    mkdirSync(workDir, { recursive: true });
    const port = options?.port ?? (await pickLoopbackPort());
    const origin = `http://127.0.0.1:${port}`;

    const baseApp = JSON.parse(readFileSync(STANDARD_CONSUMER_APP_JSON, 'utf8')) as Record<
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

    const cli = buildStandardConsumerCliArgs({
      appJsonPath,
      workDir,
      dbPath,
      originsJsonPath,
      port,
    });

    const buildStep = runRepoTsxCli('build', cli.build);
    const prepareStep = runRepoTsxCli('prepare', cli.prepare);
    const initStep = runRepoTsxCli('init', cli.init);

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
      defaultViewAssetPath: assets.defaultViewAssetPath,
      inventoryViewAssetPath: assets.inventoryViewAssetPath,
      cliSteps: [buildStep, prepareStep, initStep],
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
