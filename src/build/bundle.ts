// esbuild bundling for client (browser) and host (node) plugin exports.
//
// Path anchoring: every path handed to esbuild is anchored at the absolute
// plugin directory via `absWorkingDir`, and entry points are passed relative to
// that anchor. esbuild resolves entry points (and renders path comments in
// unminified output) against its working-dir assumption — never against the
// process cwd — so bundles are byte-identical no matter which directory the
// build was started from. The metafile is not requested at all.
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';
import type { Plugin } from 'esbuild';

import {
  ContractError,
  digestOf,
  parseDepImportSpecifier,
  resolveSharedExternalTarget,
} from '../contracts/index.js';
import type {
  ExportDependencyDecl,
  PublishedExportInput,
  SharedExternalEntry,
} from '../contracts/index.js';
import { redactHostPaths } from './artifact-hygiene.js';
import type { BuildTarget } from './module-map.js';

/** Identifies the export being bundled, for error messages. */
export interface BundleContext {
  pluginId: string;
  pluginVersion: string;
  exportName: string;
  /** Absolute path of the entry file. */
  entryAbs: string;
  /** Declared cross-package export dependencies for this export. */
  dependencies?: ExportDependencyDecl[];
  /** Pre-built, content-addressed exports indexed by `${packageId}@${version}#${exportName}`. */
  publishedDeps?: ReadonlyMap<string, PublishedExportInput>;
  /** Deduplicated host-provided shared external dependencies excluded from plugin bundles. */
  sharedExternals?: readonly SharedExternalEntry[];
  onExternalMatched?: (importSpecifier: string, resolvedPath: string) => void;
  /** Target host platform for bundling (defaults to `'workerd'`). */
  target?: BuildTarget;
}

interface BundleFlavor {
  format: 'esm';
  platform: 'browser' | 'node' | 'neutral';
  target?: string;
  rewriteDshHostExternals?: boolean;
  buildTarget?: BuildTarget;
}

const MAX_ESBUILD_ERRORS = 5;
const KERNEL_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Format the canonical index key for a published export. */
export function publishedExportKey(packageId: string, version: string, exportName: string): string {
  return `${packageId}@${version}#${exportName}`;
}

/** Verify that a published export's bytes match its declared digest and byteSize. */
export function verifyPublishedExport(pub: PublishedExportInput): void {
  const key = publishedExportKey(pub.packageId, pub.version, pub.exportName);
  if (!Buffer.isBuffer(pub.bytes)) {
    throw new ContractError(`published export "${key}": bytes must be a Buffer`);
  }
  if (pub.bytes.byteLength !== pub.byteSize) {
    throw new ContractError(
      `published export "${key}": byteSize mismatch (declared ${pub.byteSize}, actual ${pub.bytes.byteLength})`,
    );
  }
  const actualDigest = digestOf(pub.bytes);
  if (actualDigest !== pub.artifactDigest) {
    throw new ContractError(
      `published export "${key}": artifactDigest mismatch (declared ${pub.artifactDigest}, actual ${actualDigest})`,
    );
  }
}

/** Index an array of PublishedExportInput by `${packageId}@${version}#${exportName}`. */
export function indexPublishedExports(
  items: PublishedExportInput[] | undefined,
): Map<string, PublishedExportInput> {
  const map = new Map<string, PublishedExportInput>();
  if (items === undefined) {
    return map;
  }
  for (const item of items) {
    const key = publishedExportKey(item.packageId, item.version, item.exportName);
    const existing = map.get(key);
    if (existing !== undefined && existing.artifactDigest !== item.artifactDigest) {
      throw new ContractError(
        `duplicate published export "${key}" with conflicting digests (${existing.artifactDigest} vs ${item.artifactDigest})`,
      );
    }
    map.set(key, item);
  }
  return map;
}

/** Bundle a browser client export: ESM, es2022, unminified. */
export function bundleClient(pluginDir: string, ctx: BundleContext): Promise<Uint8Array> {
  return runBundle(pluginDir, ctx, { format: 'esm', platform: 'browser', target: 'es2022' });
}

/** Bundle a browser view export: ESM, es2022, unminified. */
export function bundleView(pluginDir: string, ctx: BundleContext): Promise<Uint8Array> {
  return runBundle(pluginDir, ctx, { format: 'esm', platform: 'browser', target: 'es2022' });
}

/** Bundle a host export for the specified target (`'workerd'` or `'device'`). */
export function bundleHostForTarget(
  pluginDir: string,
  ctx: BundleContext,
  buildTarget: BuildTarget,
): Promise<Uint8Array> {
  return runBundle(pluginDir, ctx, {
    format: 'esm',
    platform: 'node',
    rewriteDshHostExternals: true,
    buildTarget,
  });
}

/** Bundle a reusable library export: ESM, neutral, es2022, unminified. */
export function bundleLibrary(pluginDir: string, ctx: BundleContext): Promise<Uint8Array> {
  return runBundle(pluginDir, ctx, { format: 'esm', platform: 'neutral', target: 'es2022' });
}

async function isRegularFile(filePath: string): Promise<boolean> {
  const st = await stat(filePath).catch(() => undefined);
  return st !== undefined && st.isFile();
}

/**
 * Resolve the plugin's own declared `tsconfig.json` without inheriting an
 * unrelated upper host or workspace `tsconfig.json`.
 *
 * Passing an explicit `tsconfig` ensures esbuild honors declared compiler
 * options (notably `jsx: "react-jsx"` / `"react-jsxdev"` / `"react"`) across
 * both plugin sources and `.tsx`/`.jsx` dependencies resolved inside
 * `node_modules/`. When no plugin-scoped `tsconfig.json` exists, `runBundle`
 * passes `tsconfigRaw: '{}'` so esbuild never walks up into host directories
 * and retains its standard defaults without forcing global automatic JSX.
 */
async function resolvePluginTsconfig(pluginDir: string): Promise<string | undefined> {
  const absPluginDir = path.resolve(pluginDir);

  const directTsconfig = path.join(absPluginDir, 'tsconfig.json');
  if (await isRegularFile(directTsconfig)) {
    return directTsconfig;
  }

  // Stop at a self-contained plugin package that deliberately omits tsconfig.json.
  if (await isRegularFile(path.join(absPluginDir, 'package.json'))) {
    return undefined;
  }

  // Walk upward to the nearest enclosing non-kernel package boundary (e.g. an
  // app/example package containing multiple plugin subdirectories alongside its
  // package.json and tsconfig.json), never crossing into node_modules, the
  // kernel repository root, or a monorepo workspace root.
  let nearestTsconfig: string | undefined;
  let dir = path.dirname(absPluginDir);
  while (true) {
    // Boundary stops merely end the upward SEARCH; a tsconfig already found in
    // an enclosing declared directory (e.g. an example folder owning its own
    // tsconfig.json without a package.json) remains valid — examples may live
    // directly inside the kernel repo root.
    const isHardBoundary =
      path.basename(dir) === 'node_modules' ||
      dir === KERNEL_REPO_ROOT ||
      (await isRegularFile(path.join(dir, 'pnpm-workspace.yaml')));
    if (isHardBoundary) {
      return nearestTsconfig;
    }

    const candidateTsconfig = path.join(dir, 'tsconfig.json');
    if (nearestTsconfig === undefined && (await isRegularFile(candidateTsconfig))) {
      nearestTsconfig = candidateTsconfig;
    }

    // A directory carrying its own package.json is a package boundary. This
    // includes leaf packages that ALSO own a pnpm-workspace.yaml (e.g. the
    // composer example, whose workspace file declares patchedDependencies):
    // the tsconfig beside that package.json belongs to this package, so it is
    // adopted instead of treating the leaf as a monorepo workspace root.
    if (await isRegularFile(path.join(dir, 'package.json'))) {
      return nearestTsconfig;
    }

    const parent = path.dirname(dir);
    if (parent === dir) {
      // Reached the filesystem root without ever hitting a declared ownership
      // boundary (package.json, node_modules, kernel root, or workspace root):
      // the plugin is unowned, so ancestor tsconfigs must not leak into it.
      return undefined;
    }
    dir = parent;
  }
}

async function runBundle(
  pluginDir: string,
  ctx: BundleContext,
  flavor: BundleFlavor,
): Promise<Uint8Array> {
  const absPluginDir = path.resolve(pluginDir);
  const entryRel = path.relative(absPluginDir, ctx.entryAbs).split(path.sep).join('/');
  const pluginTsconfig = await resolvePluginTsconfig(absPluginDir);
  let pluginError: ContractError | undefined;
  const depPlugin = createPublishedDepsPlugin(ctx, (err) => {
    pluginError ??= err;
  });
  const plugins: Plugin[] = [depPlugin];
  if (flavor.rewriteDshHostExternals) {
    plugins.push(createDshHostExternalsPlugin(flavor.buildTarget ?? ctx.target ?? 'workerd'));
  }
  if (ctx.sharedExternals !== undefined && ctx.sharedExternals.length > 0) {
    plugins.push(createSharedExternalsPlugin(ctx.sharedExternals, ctx.onExternalMatched));
  }
  let result;
  try {
    result = await build({
      absWorkingDir: absPluginDir,
      entryPoints: [entryRel],
      outfile: 'bundle.js',
      bundle: true,
      write: false,
      sourcemap: false,
      minify: false,
      logLevel: 'silent',
      legalComments: 'none',
      format: flavor.format,
      platform: flavor.platform,
      plugins,
      ...(flavor.target !== undefined ? { target: flavor.target } : {}),
      ...(pluginTsconfig !== undefined ? { tsconfig: pluginTsconfig } : { tsconfigRaw: '{}' }),
    });
  } catch (error) {
    if (pluginError !== undefined) {
      throw pluginError;
    }
    if (error instanceof ContractError) {
      throw error;
    }
    throw new ContractError(
      `bundling failed for plugin "${ctx.pluginId}" (version ${ctx.pluginVersion}) ` +
        `export "${ctx.exportName}" entry ${entryRel}: ${redactHostPaths(describeEsbuildError(error))}`,
    );
  }
  const output = result.outputFiles?.[0];
  if (output === undefined) {
    throw new ContractError(
      `bundling produced no output for plugin "${ctx.pluginId}" (version ${ctx.pluginVersion}) ` +
        `export "${ctx.exportName}" entry ${entryRel}`,
    );
  }
  return sanitizeBundleBytes(output.contents);
}

const HOST_ABS_PATH_PREFIXES: readonly [string, string, string] = [
  ['/', 'home', '/'].join(''),
  ['/', 'Users', '/'].join(''),
  ['/', 'tmp', '/'].join(''),
];
const HOST_USER_SEGMENT_RE = /\/(?:home|Users|tmp)\/[^/"'\s`),;:]*\//g;
// esbuild renders dependency modules outside the build root as a `../` climb
// followed by the absolute remainder. When that remainder reaches its first
// `node_modules/` boundary, the climb length and the directory names in
// between vary with the machine's checkout location, so the escape prefix is
// canonicalized away (a climb that lands directly on `node_modules/` — the
// in-tree dependency layout — is left untouched, as are keys that never pass
// through a `node_modules/` segment).
const ESCAPED_MODULE_KEY_RE =
  /^(\s*)(\/\/ ?|")((?:\.\.\/)+)(?!\.\.\/)(?!node_modules\/)[^\s"'`]*?node_modules\//;
const HOST_MODULE_KEY_RE = /^(\s*)(\/\/ ?|")(?:\.\.\/)*\/?\[host\]\/[^\s"'`]*?node_modules\//;

function lineLeaksHostPath(line: string): boolean {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith('//')) return false;
  return HOST_ABS_PATH_PREFIXES.some((prefix) => trimmed.includes(prefix));
}

/**
 * Bundled JS must never carry host filesystem paths — and its identity must
 * never depend on where the build ran: esbuild quotes each module's path both
 * in separator comments and inside wrapper module keys
 * (`__commonJS({ "<path>" ... })`), and when dependency directories are
 * reached through symlinks those paths resolve outside the build root (host
 * home/user/temp directories, or a sibling checkout). Canonicalize escaped
 * module keys and comments to their node_modules-relative tail, strip
 * host-path comment lines, and rewrite the host-identifying segment of
 * remaining occurrences so two machines building the same sources hash
 * identically no matter where their checkouts or linked dependency trees
 * live. Keys without a `node_modules/` segment keep their neutralized
 * `[host]` form; repo-relative module comments and ordinary code are
 * untouched.
 */
export function sanitizeBundleBytes(contents: Uint8Array): Uint8Array {
  const text = Buffer.from(contents).toString('utf8');
  const canonicalized = text
    .split('\n')
    .map((line) => line.replace(ESCAPED_MODULE_KEY_RE, '$1$2node_modules/'))
    .join('\n');
  if (!HOST_ABS_PATH_PREFIXES.some((prefix) => canonicalized.includes(prefix))) {
    if (canonicalized === text) {
      return contents;
    }
    return Buffer.from(canonicalized, 'utf8');
  }
  const noCommentLeaks = canonicalized
    .split('\n')
    .filter((line) => !lineLeaksHostPath(line))
    .join('\n');
  const neutralized = noCommentLeaks.replace(HOST_USER_SEGMENT_RE, '/[host]/');
  const sanitized = neutralized
    .split('\n')
    .map((line) => line.replace(HOST_MODULE_KEY_RE, '$1$2node_modules/'))
    .join('\n');
  return Buffer.from(sanitized, 'utf8');
}

function createPublishedDepsPlugin(
  ctx: BundleContext,
  onError: (err: ContractError) => void,
): Plugin {
  const declared = ctx.dependencies ?? [];
  const published = ctx.publishedDeps ?? new Map<string, PublishedExportInput>();
  return {
    name: 'aiapp-published-deps',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^aiapp:dep\// }, (args) => {
        let packageId: string;
        let exportName: string;
        try {
          const parsed = parseDepImportSpecifier(
            args.path,
            `plugin "${ctx.pluginId}" (version ${ctx.pluginVersion}) export "${ctx.exportName}"`,
          );
          packageId = parsed.packageId;
          exportName = parsed.exportName;
        } catch (error) {
          const err =
            error instanceof ContractError
              ? error
              : new ContractError(
                  `plugin "${ctx.pluginId}" (version ${ctx.pluginVersion}) export "${ctx.exportName}": ` +
                    `invalid dependency specifier "${args.path}" (expected "aiapp:dep/<packageId>/<exportName>")`,
                );
          onError(err);
          return { errors: [{ text: err.message }] };
        }
        const decl = declared.find((d) => d.packageId === packageId && d.exportName === exportName);
        if (decl === undefined) {
          const err = new ContractError(
            `plugin "${ctx.pluginId}" (version ${ctx.pluginVersion}) export "${ctx.exportName}": ` +
              `undeclared dependency "${args.path}" (must be declared in plugin.json dependencies)`,
          );
          onError(err);
          return { errors: [{ text: err.message }] };
        }
        const key = publishedExportKey(decl.packageId, decl.version, decl.exportName);
        const pub = published.get(key);
        if (pub === undefined) {
          const err = new ContractError(
            `plugin "${ctx.pluginId}" (version ${ctx.pluginVersion}) export "${ctx.exportName}": ` +
              `missing published dependency "${key}"`,
          );
          onError(err);
          return { errors: [{ text: err.message }] };
        }
        try {
          verifyPublishedExport(pub);
        } catch (error) {
          const err = error instanceof ContractError ? error : new ContractError(String(error));
          onError(err);
          return { errors: [{ text: err.message }] };
        }
        if (decl.artifactDigest !== undefined && pub.artifactDigest !== decl.artifactDigest) {
          const err = new ContractError(
            `plugin "${ctx.pluginId}" (version ${ctx.pluginVersion}) export "${ctx.exportName}": ` +
              `dependency "${key}" artifactDigest mismatch (declared ${decl.artifactDigest}, actual ${pub.artifactDigest})`,
          );
          onError(err);
          return { errors: [{ text: err.message }] };
        }
        if (pub.exportKind === 'shell' || pub.exportKind === 'public-detail') {
          const err = new ContractError(
            `plugin "${ctx.pluginId}" (version ${ctx.pluginVersion}) export "${ctx.exportName}": ` +
              `cannot import ${pub.exportKind} export "${key}" as a module dependency`,
          );
          onError(err);
          return { errors: [{ text: err.message }] };
        }
        return { path: key, namespace: 'aiapp-dep' };
      });

      pluginBuild.onLoad({ filter: /.*/, namespace: 'aiapp-dep' }, (args) => {
        const pub = published.get(args.path);
        if (pub === undefined) {
          const err = new ContractError(
            `plugin "${ctx.pluginId}" (version ${ctx.pluginVersion}) export "${ctx.exportName}": ` +
              `missing published dependency "${args.path}"`,
          );
          onError(err);
          return { errors: [{ text: err.message }] };
        }
        return { contents: pub.bytes, loader: 'js' };
      });
    },
  };
}

function createSharedExternalsPlugin(
  externals: readonly SharedExternalEntry[],
  onMatched?: (importSpecifier: string, resolvedPath: string) => void,
): Plugin {
  return {
    name: 'aiapp-shared-externals',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.path.startsWith('aiapp:dep/')) {
          return null;
        }
        const match = resolveSharedExternalTarget(args.path, externals);
        if (match === null) {
          return null;
        }
        onMatched?.(args.path, match.resolvedPath);
        return {
          path: match.resolvedPath,
          external: true,
        };
      });
    },
  };
}

function createDshHostExternalsPlugin(buildTarget: BuildTarget): Plugin {
  return {
    name: 'aiapp-dsh-host-externals',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^@deepseek-ai\/cordis$/ }, () => ({
        path: './cordis.js',
        external: true,
      }));
      // Layered filesystem capability handling:
      // - On `workerd`, `node:fs/promises` is routed to the capability-limited
      //   bridge (`./host-node-fs-promises.js`, role 'shim'): VFS-legal paths
      //   (the Worker's own /dev/null) forward to the platform VFS, everything
      //   else is a device-only capability and yields a structured
      //   host_unsupported error mapped to HTTP 501 by the wrapper. The shim is
      //   part of the deterministic module graph (never a dispatch-time text
      //   rewrite).
      // - On `device`, `node:fs/promises` stays external for the native bridge.
      // - Device-exclusive `aiapp:device/fs` binds to the structured
      //   unsupported stub on `workerd` and stays external for the native
      //   device bridge on `device`.
      pluginBuild.onResolve({ filter: /^node:fs\/promises$/ }, () => ({
        path: buildTarget === 'workerd' ? './host-node-fs-promises.js' : 'node:fs/promises',
        external: true,
      }));
      pluginBuild.onResolve({ filter: /^aiapp:device\/fs$/ }, () => ({
        path: buildTarget === 'workerd' ? './aiapp-device-fs.js' : 'aiapp:device/fs',
        external: true,
      }));
    },
  };
}

const FORBIDDEN_OWN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OWN_KEYS.has(key)) return false;
  }
  return true;
}

function describeEsbuildError(error: unknown): string {
  if (isRecord(error) && 'errors' in error) {
    const errors = error['errors'];
    if (Array.isArray(errors) && errors.length > 0) {
      const messages = errors.slice(0, MAX_ESBUILD_ERRORS).map((item) => {
        if (!isRecord(item)) {
          return String(item);
        }
        const rawText = item['text'];
        const text = typeof rawText === 'string' ? rawText : String(rawText);
        const loc = item['location'];
        const where =
          isRecord(loc) && typeof loc['file'] === 'string'
            ? ` (${loc['file']}:${String(loc['line'])}:${String(loc['column'])})`
            : '';
        return `${text}${where}`;
      });
      return messages.join('; ');
    }
  }
  return error instanceof Error ? error.message : String(error);
}
