// esbuild bundling for client (browser) and host (node) plugin exports.
//
// Path anchoring: every path handed to esbuild is anchored at the absolute
// plugin directory via `absWorkingDir`, and entry points are passed relative to
// that anchor. esbuild resolves entry points (and renders path comments in
// unminified output) against its working-dir assumption — never against the
// process cwd — so bundles are byte-identical no matter which directory the
// build was started from. The metafile is not requested at all.
import path from 'node:path';

import { build } from 'esbuild';

import { ContractError } from '../contracts/index.js';

/** Identifies the export being bundled, for error messages. */
export interface BundleContext {
  pluginId: string;
  pluginVersion: string;
  exportName: string;
  /** Absolute path of the entry file. */
  entryAbs: string;
}

interface BundleFlavor {
  format: 'esm';
  platform: 'browser' | 'node';
  target?: string;
}

const MAX_ESBUILD_ERRORS = 5;

/** Bundle a browser client export: ESM, es2022, unminified. */
export function bundleClient(pluginDir: string, ctx: BundleContext): Promise<Uint8Array> {
  return runBundle(pluginDir, ctx, { format: 'esm', platform: 'browser', target: 'es2022' });
}

/** Bundle a browser view export: ESM, es2022, unminified. */
export function bundleView(pluginDir: string, ctx: BundleContext): Promise<Uint8Array> {
  return runBundle(pluginDir, ctx, { format: 'esm', platform: 'browser', target: 'es2022' });
}

/** Bundle a node host export: ESM (default export preserved), unminified. */
export function bundleHost(pluginDir: string, ctx: BundleContext): Promise<Uint8Array> {
  return runBundle(pluginDir, ctx, { format: 'esm', platform: 'node' });
}

async function runBundle(
  pluginDir: string,
  ctx: BundleContext,
  flavor: BundleFlavor,
): Promise<Uint8Array> {
  const entryRel = path.relative(pluginDir, ctx.entryAbs).split(path.sep).join('/');
  let result;
  try {
    result = await build({
      absWorkingDir: pluginDir,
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
      ...(flavor.target !== undefined ? { target: flavor.target } : {}),
    });
  } catch (error) {
    if (error instanceof ContractError) {
      throw error;
    }
    throw new ContractError(
      `bundling failed for plugin "${ctx.pluginId}" (version ${ctx.pluginVersion}) ` +
        `export "${ctx.exportName}" entry ${ctx.entryAbs}: ${describeEsbuildError(error)}`,
    );
  }
  const output = result.outputFiles?.[0];
  if (output === undefined) {
    throw new ContractError(
      `bundling produced no output for plugin "${ctx.pluginId}" (version ${ctx.pluginVersion}) ` +
        `export "${ctx.exportName}" entry ${ctx.entryAbs}`,
    );
  }
  return output.contents;
}

function describeEsbuildError(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'errors' in error) {
    const errors = (error as { errors?: unknown }).errors;
    if (Array.isArray(errors) && errors.length > 0) {
      const messages = errors.slice(0, MAX_ESBUILD_ERRORS).map((item) => {
        const e = item as { text?: unknown; location?: { file?: unknown; line?: unknown; column?: unknown } };
        const text = typeof e.text === 'string' ? e.text : String(e.text);
        const loc = e.location;
        const where =
          loc && typeof loc.file === 'string'
            ? ` (${loc.file}:${String(loc.line)}:${String(loc.column)})`
            : '';
        return `${text}${where}`;
      });
      return messages.join('; ');
    }
  }
  return error instanceof Error ? error.message : String(error);
}
