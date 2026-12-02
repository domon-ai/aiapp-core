/**
 * Consumer entry contract for `examples/official-web-composer-shortcuts`.
 *
 * Supports two declarative app compositions over the same shell & composer:
 * - `with-shortcuts` (App A): includes `parity-slice-official-shortcuts` (`shortcutsContribution`)
 * - `composer-only`  (App B): omits `parity-slice-official-shortcuts` completely
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { launchDev, type LaunchResult } from '../../src/launcher/index.js';

const EXAMPLE_DIR = dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = resolve(EXAMPLE_DIR, '..');
const REPO_ROOT = resolve(EXAMPLES_DIR, '..');

export type ComposerShortcutsVariant = 'with-shortcuts' | 'composer-only';

export const COMPOSER_SHORTCUTS_ROOT_DIR = EXAMPLE_DIR;
export const COMPOSER_SHORTCUTS_APP_WITH_SHORTCUTS_JSON = join(EXAMPLE_DIR, 'app-with-shortcuts.json');
export const COMPOSER_SHORTCUTS_APP_COMPOSER_ONLY_JSON = join(EXAMPLE_DIR, 'app-composer-only.json');
export const COMPOSER_SHORTCUTS_ORIGINS_JSON = join(EXAMPLE_DIR, 'origins.json');
export const COMPOSER_SHORTCUTS_SHELL_DIR = join(EXAMPLE_DIR, 'shell');
export const COMPOSER_SHORTCUTS_EDITOR_DIR = join(EXAMPLE_DIR, 'composer');
export const COMPOSER_SHORTCUTS_HOST_DIR = join(EXAMPLES_DIR, 'dsh-official-composer', 'action');

export const PARITY_SLICE_DIR = join(EXAMPLES_DIR, 'official-web-parity-slice');
export const PARITY_SLICE_PLUGIN_DIR = join(PARITY_SLICE_DIR, 'plugin');
export const PARITY_SLICE_PREPARE_SCRIPT = join(PARITY_SLICE_DIR, 'prepare-parity-slice.ts');

export const COMPOSER_SHORTCUTS_DSH_KERNEL_VERSION = '0.2.2-rc.4';
export const COMPOSER_VIEW_ID = 'composer';
export const SHORTCUTS_CONTRIBUTION_VIEW_ID = 'shortcuts';

export interface ComposerShortcutsCliStepResult {
  readonly stage: 'install-plugin-deps' | 'prepare-upstream' | 'build' | 'prepare' | 'init';
  readonly command: readonly string[];
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export class ComposerShortcutsPipelineError extends Error {
  readonly stage: ComposerShortcutsCliStepResult['stage'];
  readonly command: readonly string[];
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;

  constructor(step: ComposerShortcutsCliStepResult) {
    const summary = step.stderr.trim() || step.stdout.trim() || `exit ${step.exitCode}`;
    super(`composer-shortcuts ${step.stage} failed (exit ${step.exitCode}): ${summary}`);
    this.name = 'ComposerShortcutsPipelineError';
    this.stage = step.stage;
    this.command = step.command;
    this.exitCode = step.exitCode;
    this.stdout = step.stdout;
    this.stderr = step.stderr;
  }
}

export interface ComposerShortcutsViewManifestItem {
  readonly id: string;
  readonly label: string;
  readonly url: string;
}

export interface ComposerShortcutsViewManifest {
  readonly default: string;
  readonly items: readonly ComposerShortcutsViewManifestItem[];
}

export interface BuiltAssetEntry {
  readonly fileName: string;
  readonly path: string;
  readonly byteSize: number;
  readonly text: string;
}

export interface LaunchedComposerShortcutsApp {
  readonly variant: ComposerShortcutsVariant;
  readonly rootDir: string;
  readonly workDir: string;
  readonly dbPath: string;
  readonly appJsonPath: string;
  readonly originsJsonPath: string;
  readonly origin: string;
  readonly port: number;
  readonly releaseId: string;
  readonly clientAssetPath: string;
  readonly viewManifest: ComposerShortcutsViewManifest;
  readonly compositionLockText: string;
  readonly builtAssets: readonly BuiltAssetEntry[];
  readonly cliSteps: readonly ComposerShortcutsCliStepResult[];
  readonly launched: LaunchResult;
  readonly close: () => Promise<void>;
}

function runCommandStep(
  stage: ComposerShortcutsCliStepResult['stage'],
  command: readonly string[],
): ComposerShortcutsCliStepResult {
  const proc = spawnSync(command[0]!, command.slice(1), {
    cwd: REPO_ROOT,
    env: process.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const result: ComposerShortcutsCliStepResult = {
    stage,
    command,
    exitCode: proc.status ?? 1,
    stdout: proc.stdout ?? '',
    stderr: proc.stderr ?? '',
  };
  if (proc.error !== undefined) {
    throw new ComposerShortcutsPipelineError({
      ...result,
      stderr: result.stderr || proc.error.message,
    });
  }
  if (result.exitCode !== 0) {
    throw new ComposerShortcutsPipelineError(result);
  }
  return result;
}

function runRepoTsxCli(
  stage: ComposerShortcutsCliStepResult['stage'],
  scriptArgs: readonly string[],
): ComposerShortcutsCliStepResult {
  return runCommandStep(stage, [process.execPath, '--import', 'tsx', ...scriptArgs]);
}

function ensureOfflinePluginDeps(
  dir: string,
  steps: ComposerShortcutsCliStepResult[],
): void {
  if (existsSync(join(dir, 'node_modules'))) {
    return;
  }
  const step = runCommandStep('install-plugin-deps', [
    'pnpm',
    '--dir',
    dir,
    'install',
    '--ignore-workspace',
    '--frozen-lockfile',
    '--offline',
  ]);
  steps.push(step);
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

function parseAssembledHtmlAssets(
  html: string,
  variant: ComposerShortcutsVariant,
): {
  clientAssetPath: string;
  viewManifest: ComposerShortcutsViewManifest;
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

  const parsed = JSON.parse(viewsMatch[1]) as Partial<ComposerShortcutsViewManifest>;
  if (typeof parsed.default !== 'string' || !Array.isArray(parsed.items) || parsed.items.length === 0) {
    throw new Error(`Malformed #aiapp-views manifest in assembled index.html: ${viewsMatch[1]}`);
  }

  const composerItem = parsed.items.find((item) => item?.id === COMPOSER_VIEW_ID);
  if (!composerItem?.url) {
    throw new Error(`Missing "${COMPOSER_VIEW_ID}" URL in #aiapp-views manifest: ${viewsMatch[1]}`);
  }

  const shortcutsItem = parsed.items.find((item) => item?.id === SHORTCUTS_CONTRIBUTION_VIEW_ID);
  if (variant === 'with-shortcuts' && !shortcutsItem?.url) {
    throw new Error(`Missing "${SHORTCUTS_CONTRIBUTION_VIEW_ID}" URL in #aiapp-views manifest: ${viewsMatch[1]}`);
  }
  if (variant === 'composer-only' && shortcutsItem !== undefined) {
    throw new Error(`Unexpected "${SHORTCUTS_CONTRIBUTION_VIEW_ID}" view in composer-only manifest: ${viewsMatch[1]}`);
  }

  return {
    clientAssetPath: clientMatch[1],
    viewManifest: {
      default: parsed.default,
      items: parsed.items,
    },
  };
}

function readCompositionLockText(workDir: string, releaseId: string): string {
  const candidates = [
    join(workDir, 'lock.json'),
    join(workDir, 'releases', releaseId, 'composition.lock'),
    join(workDir, 'composition.lock'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return readFileSync(candidate, 'utf8');
    }
  }
  throw new Error(`Could not find composition lock in workDir (${candidates.join(', ')})`);
}

function collectBuiltAssets(workDir: string, releaseId: string): BuiltAssetEntry[] {
  const dirCandidates = [
    join(workDir, 'artifacts'),
    join(workDir, 'releases', releaseId, 'assets'),
  ];
  const entries: BuiltAssetEntry[] = [];
  for (const dir of dirCandidates) {
    if (!existsSync(dir)) continue;
    for (const fileName of readdirSync(dir).sort()) {
      const fullPath = join(dir, fileName);
      const st = statSync(fullPath);
      if (!st.isFile()) continue;
      entries.push({
        fileName,
        path: fullPath,
        byteSize: st.size,
        text: readFileSync(fullPath, 'utf8'),
      });
    }
  }
  if (entries.length === 0) {
    throw new Error(`No built assets found in ${dirCandidates.join(' or ')}`);
  }
  return entries;
}

/**
 * Build, prepare, initialize, and launch either `with-shortcuts` (App A) or
 * `composer-only` (App B) in an isolated temp dir on an ephemeral loopback port.
 */
export async function launchComposerShortcutsApp(options: {
  variant: ComposerShortcutsVariant;
  port?: number;
  tempPrefix?: string;
}): Promise<LaunchedComposerShortcutsApp> {
  const { variant } = options;
  if (variant !== 'with-shortcuts' && variant !== 'composer-only') {
    throw new Error(`Unsupported variant "${String(variant)}" (expected "with-shortcuts" or "composer-only")`);
  }

  const defaultPrefix =
    variant === 'with-shortcuts' ? 'aiapp-composer-with-shortcuts-' : 'aiapp-composer-only-';
  const rootDir = mkdtempSync(join(tmpdir(), options.tempPrefix ?? defaultPrefix));
  const workDir = join(rootDir, 'work');
  const dbPath = join(workDir, 'db.sqlite');
  const appJsonPath = join(rootDir, 'app.resolved.json');
  const originsJsonPath = join(rootDir, 'origins.json');
  const cliSteps: ComposerShortcutsCliStepResult[] = [];
  let launched: LaunchResult | undefined;

  try {
    mkdirSync(workDir, { recursive: true });
    const port = options.port ?? (await pickLoopbackPort());
    const origin = `http://127.0.0.1:${port}`;

    const baseAppPath =
      variant === 'with-shortcuts'
        ? COMPOSER_SHORTCUTS_APP_WITH_SHORTCUTS_JSON
        : COMPOSER_SHORTCUTS_APP_COMPOSER_ONLY_JSON;
    const baseApp = JSON.parse(readFileSync(baseAppPath, 'utf8')) as Record<string, unknown>;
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

    ensureOfflinePluginDeps(COMPOSER_SHORTCUTS_ROOT_DIR, cliSteps);
    if (variant === 'with-shortcuts') {
      ensureOfflinePluginDeps(PARITY_SLICE_PLUGIN_DIR, cliSteps);
      cliSteps.push(
        runRepoTsxCli('prepare-upstream', [
          'examples/official-web-parity-slice/prepare-parity-slice.ts',
        ]),
      );
    }

    const pluginArgs: string[] = [
      '--plugin',
      `composer-shortcuts-shell=${COMPOSER_SHORTCUTS_SHELL_DIR}`,
      '--plugin',
      `composer-shortcuts-editor=${COMPOSER_SHORTCUTS_EDITOR_DIR}`,
      '--plugin',
      `dsh-official-composer-host=${COMPOSER_SHORTCUTS_HOST_DIR}`,
    ];
    if (variant === 'with-shortcuts') {
      pluginArgs.push('--plugin', `parity-slice-official-shortcuts=${PARITY_SLICE_PLUGIN_DIR}`);
    }

    const buildStep = runRepoTsxCli('build', [
      'scripts/build.ts',
      appJsonPath,
      workDir,
      ...pluginArgs,
    ]);
    cliSteps.push(buildStep);

    cliSteps.push(
      runRepoTsxCli('prepare', [
        'scripts/kernel-admin.ts',
        dbPath,
        workDir,
        'prepare',
        '--version',
        COMPOSER_SHORTCUTS_DSH_KERNEL_VERSION,
      ]),
    );
    cliSteps.push(
      runRepoTsxCli('init', [
        'scripts/db-init.ts',
        dbPath,
        workDir,
        '--origins',
        originsJsonPath,
      ]),
    );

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
    const assets = parseAssembledHtmlAssets(html, variant);
    const compositionLockText = readCompositionLockText(workDir, releaseId);
    const builtAssets = collectBuiltAssets(workDir, releaseId);

    let closed = false;
    return {
      variant,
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
      compositionLockText,
      builtAssets,
      cliSteps,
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

function parseCliArgs(argv: string[]): { variant: ComposerShortcutsVariant; port?: number } {
  let variant: ComposerShortcutsVariant | undefined;
  let port: number | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--variant') {
      const value = argv[++i];
      if (value !== 'with-shortcuts' && value !== 'composer-only') {
        throw new Error(`Invalid --variant "${String(value)}" (expected "with-shortcuts" or "composer-only")`);
      }
      variant = value;
    } else if (arg === '--port') {
      const raw = argv[++i];
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
        throw new Error(`Invalid --port "${String(raw)}"`);
      }
      port = parsed;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (!variant) {
    throw new Error('Missing required --variant <with-shortcuts|composer-only>');
  }
  return { variant, port };
}

async function runCli(): Promise<void> {
  const { variant, port } = parseCliArgs(process.argv.slice(2));
  const app = await launchComposerShortcutsApp({ variant, port });
  console.log(
    JSON.stringify(
      {
        variant: app.variant,
        releaseId: app.releaseId,
        origin: app.origin,
        port: app.port,
        clientAssetPath: app.clientAssetPath,
        viewManifest: app.viewManifest,
        builtAssetCount: app.builtAssets.length,
      },
      null,
      2,
    ),
  );

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.once('SIGINT', () => {
    void shutdown();
  });
  process.once('SIGTERM', () => {
    void shutdown();
  });
}

const isMain =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  runCli().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
