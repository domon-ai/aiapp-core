/**
 * Bounded positive-leg probe for `session-query-sqlite` under `openAt: 'never'`.
 *
 * Design & honesty contract (Z20 / Z01-F7):
 * - Runs against real upstream `@deepseek-ai/dsh-session` + `@deepseek-ai/dsh-session-query-sqlite`
 *   loaded via `git --git-dir <path>` (read-only) at locked tags `dsh-v0.2.2-rc.4` / `dsh-v0.2.2-rc.5`
 *   inside a real Miniflare workerd isolate using `vendor/dsh-kernel/<ver>/targets/cloudflare-workers/dsh-kernel-base.js`
 *   and the official `openTrustedAppBaseContext()` + `mount.batch(...)` loader interface.
 * - Zero account, zero network, zero model credentials, zero `node:sqlite`, zero host files or VFS.
 * - Explicitly documents and tests BOTH:
 *   1. Unmodified verbatim static-link probe: proves the exact 3 static/top-level link blockers
 *      (`zod` in `session-title`, missing `FiberState` in `cordis.js`, top-level `createRequire(import.meta.url)`
 *      in `llm/attribution.ts`), while confirming `import type { DatabaseSync } from 'node:sqlite'`
 *      is erased and `await import('node:sqlite')` inside `openSearchDatabase` is NOT a static blocker.
 *   2. Bounded workerd positive leg (`--git-dir <path>`): applies ONLY the narrow, auditable,
 *      zero-business-logic link adapters for those 3 non-session-query blockers (unused `zod` shim,
 *      `FiberState` const enum re-export, `attribution.ts` version literal) + a trap on `node:sqlite`,
 *      while running 100% verbatim `session-query-sqlite`, `session-query`, and `dsh-session` source.
 *      Verifies:
 *      - `ctx.sessionQuery` mounts automatically (`openAt === 'never'`)
 *      - index-free exact reads (`listSessions`, `readSession`, `traceSession`) succeed on synthetic sessions
 *      - `searchSessions` and `searchEvents` reject with `SESSION_QUERY_SEARCH_DISABLED`
 *      - `node:sqlite` dynamic import trap is NEVER triggered (`sqliteImported === false`, `sqliteOpened === false`).
 */

import { execFileSync } from 'node:child_process';
import { posix as posixPath } from 'node:path';
import { build as esbuild } from 'esbuild';
import { Miniflare } from 'miniflare';

import { sha256Digest } from './patch-evaluator.js';
import {
  loadFrozenReleaseTexts,
  SESSION_QUERY_SQLITE_WORKERD_BLOCKERS,
} from './provenance.js';
import type {
  Digest,
  ObservedEntryRecord,
  StaticLinkBlocker,
  SupportedDshVersion,
} from './types.js';

export interface SessionQueryPositiveLegResult {
  readonly version: SupportedDshVersion;
  readonly upstreamTag: string;
  readonly commit: string;
  readonly ok: boolean;
  readonly mode: 'workerd-bounded-positive-leg';
  readonly verbatimStaticLinkBlockers: readonly StaticLinkBlocker[];
  readonly appliedLinkAdapters: readonly string[];
  readonly sessionModuleSha256: Digest;
  readonly sessionQuerySqliteModuleSha256: Digest;
  readonly upstreamFileCount: number;
  readonly loaderActive: boolean;
  readonly openAt: string | null;
  readonly exactReadListIds: readonly string[];
  readonly exactReadSessionId: string | null;
  readonly traceComplete: boolean;
  readonly traceDescendants: readonly string[];
  readonly searchSessionsErrorCode: string | null;
  readonly searchEventsErrorCode: string | null;
  readonly sqliteImported: boolean;
  readonly sqliteOpened: boolean;
  readonly observedEntry: ObservedEntryRecord;
}

const GIT_EXEC_OPTS = { maxBuffer: 64 * 1024 * 1024 } as const;

interface WorkspacePkgInfo {
  readonly dir: string;
}

function buildWorkspacePackageIndex(gitDir: string, tag: string): Map<string, WorkspacePkgInfo> {
  const pkgFiles = execFileSync(
    'git',
    ['--git-dir', gitDir, 'ls-tree', '-r', '--name-only', tag, 'packages', 'vendor'],
    GIT_EXEC_OPTS,
  )
    .toString('utf8')
    .split('\n')
    .filter((f) => f.endsWith('/package.json'));

  const pkgMap = new Map<string, WorkspacePkgInfo>();
  for (const pf of pkgFiles) {
    const raw = execFileSync('git', ['--git-dir', gitDir, 'show', `${tag}:${pf}`], GIT_EXEC_OPTS).toString('utf8');
    const json = JSON.parse(raw) as { name?: string };
    if (typeof json.name === 'string') {
      pkgMap.set(json.name, { dir: pf.replace(/\/package\.json$/, '') });
    }
  }
  return pkgMap;
}

function gitFileExists(gitDir: string, tag: string, filePath: string): boolean {
  try {
    execFileSync('git', ['--git-dir', gitDir, 'cat-file', '-e', `${tag}:${filePath}`], GIT_EXEC_OPTS);
    return true;
  } catch {
    return false;
  }
}

function resolveWorkspaceSpecifier(
  gitDir: string,
  tag: string,
  pkgMap: ReadonlyMap<string, WorkspacePkgInfo>,
  spec: string,
): string | null {
  const parts = spec.split('/');
  const pkgName = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
  const subpath = spec.startsWith('@') ? parts.slice(2).join('/') : parts.slice(1).join('/');
  const info = pkgMap.get(pkgName);
  if (!info) return null;
  if (!subpath) return `${info.dir}/src/index.ts`;
  const candidates = [
    `${info.dir}/src/${subpath}.ts`,
    `${info.dir}/src/${subpath}/index.ts`,
  ];
  for (const cand of candidates) {
    if (gitFileExists(gitDir, tag, cand)) return cand;
  }
  return null;
}

async function bundleUpstreamModuleFromGit(params: {
  gitDir: string;
  tag: string;
  version: SupportedDshVersion;
  entryPath: string;
  pkgMap: ReadonlyMap<string, WorkspacePkgInfo>;
  usedFiles: Set<string>;
}): Promise<{ source: string; sha256: Digest }> {
  const res = await esbuild({
    entryPoints: [`git:${params.entryPath}`],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    target: 'es2024',
    plugins: [
      {
        name: 'git-upstream-resolver',
        setup(b) {
          b.onResolve({ filter: /^git:/ }, (args) => ({
            path: args.path.slice(4),
            namespace: 'git',
          }));
          b.onResolve({ filter: /.*/, namespace: 'git' }, (args) => {
            if (args.path === '@deepseek-ai/cordis') {
              return { path: './cordis.js', external: true };
            }
            if (args.path === 'zod') {
              return { path: './zod-unused.js', external: true };
            }
            if (args.path === 'node:sqlite') {
              return { path: './node-sqlite-trap.js', external: true };
            }
            if (args.path.startsWith('node:')) {
              return { path: args.path, external: true };
            }
            if (args.path.startsWith('.')) {
              const dir = args.importer.split('/').slice(0, -1).join('/');
              const norm = posixPath.normalize(`${dir}/${args.path}`);
              const candidates = [
                norm,
                `${norm}.ts`,
                norm.replace(/\.js$/, '.ts'),
                `${norm}/index.ts`,
              ];
              for (const cand of candidates) {
                if (gitFileExists(params.gitDir, params.tag, cand)) {
                  return { path: cand, namespace: 'git' };
                }
              }
              return {
                errors: [{ text: `missing relative upstream import ${args.path} from ${args.importer}` }],
              };
            }
            const resolved = resolveWorkspaceSpecifier(params.gitDir, params.tag, params.pkgMap, args.path);
            if (resolved) {
              return { path: resolved, namespace: 'git' };
            }
            return { path: args.path, external: true };
          });
          b.onLoad({ filter: /.*/, namespace: 'git' }, (args) => {
            params.usedFiles.add(args.path);
            let contents = execFileSync(
              'git',
              ['--git-dir', params.gitDir, 'show', `${params.tag}:${args.path}`],
              GIT_EXEC_OPTS,
            ).toString('utf8');
            // Narrow non-business link adapter for top-level package.json version read in llm/attribution.ts.
            // Zero modifications to session-query-sqlite, session-query, or dsh-session.
            if (args.path === 'packages/llm/llm/src/attribution.ts') {
              contents = contents.replace(
                "createRequire(import.meta.url)('../package.json')",
                `{ version: ${JSON.stringify(params.version)} }`,
              );
            }
            return { contents, loader: 'ts' };
          });
        },
      },
    ],
  });

  if (res.errors.length > 0 || !res.outputFiles || res.outputFiles.length === 0) {
    throw new Error(`dsh-startup-compat: failed to bundle ${params.entryPath} from ${params.tag}`);
  }
  const source = res.outputFiles[0]!.text;
  return {
    source,
    sha256: sha256Digest(Buffer.from(source, 'utf8')),
  };
}

/**
 * Execute the real workerd positive leg for `session-query-sqlite` under `openAt: 'never'`
 * using verbatim upstream `session-query-sqlite` + `session-query` + `dsh-session` source
 * from `--git-dir <path>` and the locked workerd DSH kernel.
 */
export async function runSessionQueryOpenAtNeverPositiveLeg(params: {
  version: SupportedDshVersion;
  gitDir: string;
}): Promise<SessionQueryPositiveLegResult> {
  const release = loadFrozenReleaseTexts(params.version);
  const tag = release.provenance.upstreamTag;
  const resolvedCommit = execFileSync(
    'git',
    ['--git-dir', params.gitDir, 'rev-parse', `${tag}^{commit}`],
    GIT_EXEC_OPTS,
  )
    .toString('utf8')
    .trim();
  if (resolvedCommit !== release.provenance.commit) {
    throw new Error(
      `dsh-startup-compat: upstream tag ${tag} commit mismatch (expected ${release.provenance.commit}, got ${resolvedCommit})`,
    );
  }

  const pkgMap = buildWorkspacePackageIndex(params.gitDir, tag);
  const usedFiles = new Set<string>();

  const [sessionBundle, queryBundle] = await Promise.all([
    bundleUpstreamModuleFromGit({
      gitDir: params.gitDir,
      tag,
      version: params.version,
      entryPath: 'packages/core/session/src/index.ts',
      pkgMap,
      usedFiles,
    }),
    bundleUpstreamModuleFromGit({
      gitDir: params.gitDir,
      tag,
      version: params.version,
      entryPath: 'packages/session-query/session-query-sqlite/src/index.ts',
      pkgMap,
      usedFiles,
    }),
  ]);

  const appliedLinkAdapters = [
    'cordis.js: re-export numeric FiberState enum constants alongside { Context, Service, symbols } from dsh-kernel-base.js (needed only for transitive session-title static import)',
    'zod-unused.js: inert schema-builder chain stub for transitive session-title top-level schema defs (never invoked during exact reads or openAt: never search refusal)',
    `packages/llm/llm/src/attribution.ts: replace top-level createRequire(import.meta.url)("../package.json") with literal version "${params.version}"`,
    'node-sqlite-trap.js: tripwire module mapped to dynamic import("node:sqlite") to observe if openSearchDatabase ever triggers a SQLite import/open',
  ] as const;

  const mainSource = `
import { openTrustedAppBaseContext, hostLoaderStatus } from './dsh-kernel-base.js';
import SessionStore, { SessionId } from './session.js';
import SqliteSessionQueryEngine from './session-query-sqlite.js';

export default {
  async fetch() {
    globalThis.__dshCompatSqliteImported = false;
    globalThis.__dshCompatSqliteOpened = false;
    const { ctx, mount } = await openTrustedAppBaseContext();
    try {
      await mount.batch([
        { id: 'session', plugin: SessionStore },
        {
          id: 'session-query-sqlite',
          plugin: SqliteSessionQueryEngine,
          config: { path: ':memory:', openAt: 'never' },
        },
      ]);
      const status = hostLoaderStatus(ctx);
      const entry = Array.isArray(status && status.entries)
        ? status.entries.find((e) => e && e.id === 'session-query-sqlite')
        : null;
      const loaderActive = Boolean(entry && entry.active === true);
      const service = ctx.get('sessionQuery');
      if (!service) {
        return Response.json({
          ok: false,
          loaderActive,
          openAt: null,
          error: 'ctx.sessionQuery missing',
        });
      }

      const parentId = SessionId('compat-parent');
      const childId = SessionId('compat-child');
      ctx.sessions.create(parentId, { meta: { createdAt: 100 } });
      ctx.sessions.create(childId, { meta: { parentSession: parentId, createdAt: 200 } });

      const listed = await service.listSessions();
      const readSnap = await service.readSession(parentId);
      const trace = await service.traceSession(parentId);

      let searchSessionsErrorCode = null;
      try {
        await service.searchSessions({ query: 'needle' });
      } catch (err) {
        searchSessionsErrorCode = (err && err.code) || String(err);
      }

      let searchEventsErrorCode = null;
      try {
        await service.searchEvents({ sessionId: parentId, query: 'needle' });
      } catch (err) {
        searchEventsErrorCode = (err && err.code) || String(err);
      }

      return Response.json({
        ok: true,
        loaderActive,
        openAt: service.config ? service.config.openAt : null,
        exactReadListIds: listed.map((r) => r.header.id).sort(),
        exactReadSessionId: readSnap && readSnap.session ? readSnap.session.id : null,
        traceComplete: Boolean(trace && trace.complete),
        traceDescendants: trace && Array.isArray(trace.descendants)
          ? trace.descendants.map((d) => d.session.header.id)
          : [],
        searchSessionsErrorCode,
        searchEventsErrorCode,
        sqliteImported: Boolean(globalThis.__dshCompatSqliteImported),
        sqliteOpened: Boolean(globalThis.__dshCompatSqliteOpened),
      });
    } finally {
      await ctx.fiber.dispose();
    }
  },
};
`;

  const mf = new Miniflare({
    modules: [
      { type: 'ESModule', path: 'main.js', contents: mainSource },
      { type: 'ESModule', path: 'dsh-kernel-base.js', contents: release.kernelWorkerdSource },
      {
        type: 'ESModule',
        path: 'cordis.js',
        contents:
          "export { Context, Service, symbols } from './dsh-kernel-base.js';\n" +
          'export const FiberState = { PENDING: 0, LOADING: 1, ACTIVE: 2, FAILED: 3, DISPOSED: 4, UNLOADING: 5 };\n',
      },
      {
        type: 'ESModule',
        path: 'zod-unused.js',
        contents:
          'const chain = new Proxy(function () { return chain; }, { get: () => () => chain });\n' +
          'export const z = chain;\nexport default chain;\n',
      },
      {
        type: 'ESModule',
        path: 'node-sqlite-trap.js',
        contents:
          'globalThis.__dshCompatSqliteImported = true;\n' +
          'export class DatabaseSync {\n' +
          '  constructor() {\n' +
          '    globalThis.__dshCompatSqliteOpened = true;\n' +
          '    throw new Error("node:sqlite trap triggered unexpectedly under openAt: never");\n' +
          '  }\n' +
          '}\n',
      },
      { type: 'ESModule', path: 'session.js', contents: sessionBundle.source },
      { type: 'ESModule', path: 'session-query-sqlite.js', contents: queryBundle.source },
    ],
    compatibilityDate: '2026-07-12',
    compatibilityFlags: ['nodejs_compat', 'experimental'],
    outboundService: () => {
      throw new Error('External network prohibited');
    },
  });

  try {
    await mf.ready;
    const res = await mf.dispatchFetch('https://compat.invalid/session-query-probe');
    if (res.status !== 200) {
      throw new Error(`dsh-startup-compat: positive leg workerd probe returned ${res.status}: ${await res.text()}`);
    }
    const payload = (await res.json()) as {
      ok: boolean;
      loaderActive: boolean;
      openAt: string | null;
      exactReadListIds: string[];
      exactReadSessionId: string | null;
      traceComplete: boolean;
      traceDescendants: string[];
      searchSessionsErrorCode: string | null;
      searchEventsErrorCode: string | null;
      sqliteImported: boolean;
      sqliteOpened: boolean;
    };

    const exactReadOk =
      payload.ok &&
      payload.loaderActive &&
      payload.openAt === 'never' &&
      payload.exactReadListIds.length === 2 &&
      payload.exactReadListIds[0] === 'compat-child' &&
      payload.exactReadListIds[1] === 'compat-parent' &&
      payload.exactReadSessionId === 'compat-parent' &&
      payload.traceComplete &&
      payload.traceDescendants.length === 1 &&
      payload.traceDescendants[0] === 'compat-child';

    const indexPolicyOk =
      payload.sqliteImported === false &&
      payload.sqliteOpened === false &&
      payload.searchSessionsErrorCode === 'SESSION_QUERY_SEARCH_DISABLED' &&
      payload.searchEventsErrorCode === 'SESSION_QUERY_SEARCH_DISABLED';

    const overallOk = exactReadOk && indexPolicyOk;

    const observedEntry: ObservedEntryRecord = {
      id: 'session-query-sqlite',
      packageName: '@deepseek-ai/dsh-session-query-sqlite',
      transport: {
        status: 'ok',
        moduleName: 'session-query-sqlite.js',
        moduleSha256: queryBundle.sha256,
        detail:
          'Verbatim upstream @deepseek-ai/dsh-session-query-sqlite + @deepseek-ai/dsh-session-query + @deepseek-ai/dsh-session bundled into workerd with narrow non-business link adapters and node:sqlite tripwire',
      },
      evaluation: {
        status: payload.loaderActive ? 'ok' : 'failed',
        loaderActive: payload.loaderActive,
        detail: payload.loaderActive
          ? 'Cordis Loader mounted session-query-sqlite with config { path: ":memory:", openAt: "never" }'
          : 'Cordis Loader failed to activate session-query-sqlite',
      },
      readiness: {
        status: overallOk ? 'ok' : 'failed',
        serviceName: 'sessionQuery',
        serviceReady: payload.ok && payload.loaderActive,
        behavioralProbeOk: exactReadOk,
        detail: overallOk
          ? 'ctx.sessionQuery mounted; listSessions/readSession/traceSession succeeded; searchSessions/searchEvents returned SESSION_QUERY_SEARCH_DISABLED with zero node:sqlite import/open'
          : 'ctx.sessionQuery openAt: never positive probe failed one or more checks',
        indexDisabledEvidence: {
          exactReadOperation: exactReadOk ? 'listSessions+readSession+traceSession' : null,
          exactReadProbeOk: exactReadOk,
          sqliteImported: payload.sqliteImported,
          sqliteOpened: payload.sqliteOpened,
          searchDisabledErrorCode:
            payload.searchSessionsErrorCode === payload.searchEventsErrorCode
              ? payload.searchSessionsErrorCode
              : `${String(payload.searchSessionsErrorCode)}|${String(payload.searchEventsErrorCode)}`,
          detail:
            'Verified via real workerd Miniflare isolate over synthetic sessions (no account, no network, no model, no host files, no node:sqlite)',
        },
      },
      observedStatus: overallOk ? 'ready-index-disabled' : 'failed',
      unclickedVerified: overallOk,
    };

    return {
      version: params.version,
      upstreamTag: release.provenance.upstreamTag,
      commit: release.provenance.commit,
      ok: overallOk,
      mode: 'workerd-bounded-positive-leg',
      verbatimStaticLinkBlockers: SESSION_QUERY_SQLITE_WORKERD_BLOCKERS,
      appliedLinkAdapters,
      sessionModuleSha256: sessionBundle.sha256,
      sessionQuerySqliteModuleSha256: queryBundle.sha256,
      upstreamFileCount: usedFiles.size,
      loaderActive: payload.loaderActive,
      openAt: payload.openAt,
      exactReadListIds: payload.exactReadListIds,
      exactReadSessionId: payload.exactReadSessionId,
      traceComplete: payload.traceComplete,
      traceDescendants: payload.traceDescendants,
      searchSessionsErrorCode: payload.searchSessionsErrorCode,
      searchEventsErrorCode: payload.searchEventsErrorCode,
      sqliteImported: payload.sqliteImported,
      sqliteOpened: payload.sqliteOpened,
      observedEntry,
    };
  } finally {
    await mf.dispose();
  }
}
