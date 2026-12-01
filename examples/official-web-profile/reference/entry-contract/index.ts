import { existsSync } from 'node:fs';
import { join } from 'node:path';

export interface OfficialWebEntryContract {
  readonly pinnedCommit: '3f321d32bfe382212a8ed8785c1d47a5a300aa23';
  readonly tag: 'dsh-v0.2.2-rc.4';
  readonly requiredPackageManager: 'pnpm@11.28.5';
  readonly profile: 'web';
  readonly cliEntrypoints: {
    readonly built: 'apps/cli/lib/bin.js';
    readonly source: 'apps/cli/src/bin.ts';
  };
  readonly supportedFlags: readonly [
    '--profile',
    'web',
    '--no-open',
    '--host',
    '--port',
    '--patch',
  ];
  readonly requiredBuildCommands: readonly [
    'pnpm run build:lib',
    'pnpm run build:web',
  ];
  readonly requiredRuntimeArtifacts: {
    readonly cliBin: 'apps/cli/lib/bin.js';
    readonly frontendIndex: 'apps/web/dist/index.html';
    readonly webAppEntry: 'packages/bundle/web-app/lib/index.js';
    readonly webAppPackage: '@deepseek-ai/dsh-web-app';
  };
}

export const OFFICIAL_WEB_ENTRY_CONTRACT: OfficialWebEntryContract = {
  pinnedCommit: '3f321d32bfe382212a8ed8785c1d47a5a300aa23',
  tag: 'dsh-v0.2.2-rc.4',
  requiredPackageManager: 'pnpm@11.28.5',
  profile: 'web',
  cliEntrypoints: {
    built: 'apps/cli/lib/bin.js',
    source: 'apps/cli/src/bin.ts',
  },
  supportedFlags: [
    '--profile',
    'web',
    '--no-open',
    '--host',
    '--port',
    '--patch',
  ],
  requiredBuildCommands: [
    'pnpm run build:lib',
    'pnpm run build:web',
  ],
  requiredRuntimeArtifacts: {
    cliBin: 'apps/cli/lib/bin.js',
    frontendIndex: 'apps/web/dist/index.html',
    webAppEntry: 'packages/bundle/web-app/lib/index.js',
    webAppPackage: '@deepseek-ai/dsh-web-app',
  },
};

export interface BuildOfficialWebCliArgsOptions {
  entryPath: string;
  host?: string;
  port?: number;
  patchPath?: string;
}

export function buildOfficialWebCliArgs(
  options: BuildOfficialWebCliArgsOptions,
): string[] {
  const { entryPath, host, port, patchPath } = options;
  const args: string[] = entryPath.endsWith('.ts') || entryPath.endsWith('.mts')
    ? ['--import', 'tsx/esm', entryPath]
    : [entryPath];

  // Launcher flags (--profile, --patch) must precede app flags because dsh
  // enables positional/pass-through options and forwards from the first
  // unrecognized token onward to web-startup.
  args.push('--profile', OFFICIAL_WEB_ENTRY_CONTRACT.profile);

  if (patchPath !== undefined && patchPath !== '') {
    args.push('--patch', patchPath);
  }

  args.push('--no-open');

  if (host !== undefined && host !== '') {
    args.push('--host', host);
  }

  if (port !== undefined) {
    args.push('--port', String(port));
  }

  return args;
}

export interface WebEntryPrerequisitesResult {
  ready: boolean;
  missingArtifacts: string[];
  resolvedEntryPath: string | null;
  frontendIndexPath: string | null;
}

export function validateWebEntryPrerequisites(
  rootDir: string,
): WebEntryPrerequisitesResult {
  const { cliEntrypoints, requiredRuntimeArtifacts } = OFFICIAL_WEB_ENTRY_CONTRACT;
  const builtEntryPath = join(rootDir, cliEntrypoints.built);
  const sourceEntryPath = join(rootDir, cliEntrypoints.source);
  const candidateFrontendIndexPath = join(rootDir, requiredRuntimeArtifacts.frontendIndex);
  const webAppEntryPath = join(rootDir, requiredRuntimeArtifacts.webAppEntry);
  const installedWebAppEntryPath = join(
    rootDir,
    'node_modules',
    '@deepseek-ai',
    'dsh-web-app',
    'lib',
    'index.js',
  );

  const hasBuiltEntry = existsSync(builtEntryPath);
  const hasSourceEntry = existsSync(sourceEntryPath);
  const hasFrontendIndex = existsSync(candidateFrontendIndexPath);
  const hasWebAppEntry = existsSync(webAppEntryPath) || existsSync(installedWebAppEntryPath);

  const missingArtifacts: string[] = [];
  if (!hasBuiltEntry) {
    missingArtifacts.push(requiredRuntimeArtifacts.cliBin);
  }
  if (!hasFrontendIndex) {
    missingArtifacts.push(requiredRuntimeArtifacts.frontendIndex);
  }
  if (!hasWebAppEntry) {
    missingArtifacts.push(requiredRuntimeArtifacts.webAppEntry);
  }

  const resolvedEntryPath = hasBuiltEntry
    ? builtEntryPath
    : hasSourceEntry
      ? sourceEntryPath
      : null;

  return {
    ready: missingArtifacts.length === 0,
    missingArtifacts,
    resolvedEntryPath,
    frontendIndexPath: hasFrontendIndex ? candidateFrontendIndexPath : null,
  };
}
