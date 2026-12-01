import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { BuildModule, CatalogModule, ControlModule, ServerModule } from './contracts.js';

/** Repository root, derived from this file's location (tests/helpers -> root). */
export const repoRoot: string = fileURLToPath(new URL('../../', import.meta.url));

export function exampleFullAppJson(): string {
  return join(repoRoot, 'examples', 'hello', 'app.json');
}

export function shellOnlyFixtureJson(): string {
  return join(repoRoot, 'tests', 'fixtures', 'hello-shell-only.json');
}

export function helloPluginDir(): string {
  return join(repoRoot, 'examples', 'hello', 'plugin');
}

function kernelFileUrl(relativePath: string): string {
  return pathToFileURL(join(repoRoot, relativePath)).href;
}

async function importKernelModule(relativePath: string): Promise<Record<string, unknown>> {
  return (await import(kernelFileUrl(relativePath))) as Record<string, unknown>;
}

function exportFunction(mod: Record<string, unknown>, name: string, file: string): unknown {
  const direct = mod[name];
  if (typeof direct === 'function') {
    return direct;
  }
  const fallback = mod['default'];
  if (
    fallback !== null &&
    typeof fallback === 'object' &&
    typeof (fallback as Record<string, unknown>)[name] === 'function'
  ) {
    return (fallback as Record<string, unknown>)[name];
  }
  throw new TypeError(`${file} 未导出函数 ${name}（实际类型：${typeof direct}）`);
}

export async function loadBuildModule(): Promise<BuildModule> {
  const file = 'src/build/index.ts';
  const mod = await importKernelModule(file);
  return { buildApp: exportFunction(mod, 'buildApp', file) as BuildModule['buildApp'] };
}

export async function loadControlModule(): Promise<ControlModule> {
  const file = 'src/control/index.ts';
  const mod = await importKernelModule(file);
  return {
    initHello: exportFunction(mod, 'initHello', file) as ControlModule['initHello'],
    adminReadState: exportFunction(mod, 'adminReadState', file) as ControlModule['adminReadState'],
  };
}

export async function loadCatalogModule(): Promise<CatalogModule> {
  const file = 'src/runtime/catalog.ts';
  const mod = await importKernelModule(file);
  return {
    openRuntimeReadOnly: exportFunction(
      mod,
      'openRuntimeReadOnly',
      file,
    ) as CatalogModule['openRuntimeReadOnly'],
  };
}

export async function loadServerModule(): Promise<ServerModule> {
  const file = 'src/runtime/server.ts';
  const mod = await importKernelModule(file);
  return {
    startDevServer: exportFunction(mod, 'startDevServer', file) as ServerModule['startDevServer'],
  };
}
