import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import {
  assertDshProfileExcludesBuildPlugins,
  parseDshDualNamespacePackage,
  type ParsedDualNamespacePackage,
} from '../contracts/dsh-dual-namespace.js';
import { ContractError } from '../contracts/errors.js';
import { parseJsonText } from './repro-json.js';

export interface AssemblyDualNamespaceEntry {
  readonly pluginId: string;
  readonly pluginDir?: string;
  readonly packageJson: unknown;
  readonly cordisPatchYaml?: string;
  readonly cordisPatchYamls?: readonly string[];
}

export interface ValidatedAssemblyDualNamespaces {
  readonly packages: ReadonlyMap<string, ParsedDualNamespacePackage>;
}

const MAX_CORDIS_PATCH_BYTES = 64 * 1024;
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

function isInsertOnlyCordisPatch(yamlText: string): boolean {
  const topLevelLines = yamlText
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0 && !line.trim().startsWith('#'))
    .filter((line) => !/^\s/.test(line));
  return topLevelLines.length > 0 && topLevelLines.every((line) => /^-\s*insert\s*:/.test(line.trim()));
}

function hasDualNamespaceFields(packageJson: unknown): boolean {
  if (typeof packageJson !== 'object' || packageJson === null || Array.isArray(packageJson)) {
    return false;
  }
  return Object.hasOwn(packageJson, 'dsh') || Object.hasOwn(packageJson, 'aiapp');
}

export function validateAssemblyDualNamespaces(
  entries: readonly AssemblyDualNamespaceEntry[],
  where = 'buildAssembly',
): ValidatedAssemblyDualNamespaces {
  const parsedList: Array<{ readonly pluginId: string; readonly parsed: ParsedDualNamespacePackage }> = [];
  const catalogByName = new Map<string, ParsedDualNamespacePackage>();

  for (const entry of entries) {
    if (!hasDualNamespaceFields(entry.packageJson)) {
      continue;
    }
    const entryWhere = `${where}.plugins[${JSON.stringify(entry.pluginId)}].packageJson`;
    const parsed = parseDshDualNamespacePackage(entry.packageJson, entryWhere);
    parsedList.push({ pluginId: entry.pluginId, parsed });
    catalogByName.set(entry.pluginId, parsed);
    if (parsed.name.length > 0) {
      catalogByName.set(parsed.name, parsed);
    }

    if (parsed.dsh?.bundle !== undefined) {
      const yamlTexts =
        entry.cordisPatchYamls ??
        (entry.cordisPatchYaml !== undefined ? [entry.cordisPatchYaml] : []);
      for (const yamlText of yamlTexts) {
        if (Buffer.byteLength(yamlText, 'utf8') > MAX_CORDIS_PATCH_BYTES) {
          throw new ContractError(
            `${entryWhere}.dsh.bundle.patch: cordis.patch.yml exceeds ${MAX_CORDIS_PATCH_BYTES} bytes limit`,
          );
        }
        if (!isInsertOnlyCordisPatch(yamlText)) {
          throw new ContractError(
            `${entryWhere}.dsh.bundle.patch: cordis.patch.yml must contain only top-level "- insert:" entries`,
          );
        }
      }
    }
  }

  for (const { pluginId, parsed } of parsedList) {
    if (parsed.dsh?.profile?.bundles !== undefined) {
      assertDshProfileExcludesBuildPlugins(
        parsed,
        catalogByName,
        `${where}.plugins[${JSON.stringify(pluginId)}].packageJson.dsh.profile.bundles`,
      );
    }
  }

  return { packages: new Map(parsedList.map((item) => [item.pluginId, item.parsed])) };
}

export async function validatePluginDirDualNamespaces(
  pluginDirs: Readonly<Record<string, string>>,
  where = 'buildApp',
): Promise<ValidatedAssemblyDualNamespaces> {
  const entries: AssemblyDualNamespaceEntry[] = [];

  for (const [pluginId, dir] of Object.entries(pluginDirs)) {
    const pluginAbs = path.resolve(dir);
    const pluginReal = await realpath(pluginAbs).catch(() => pluginAbs);
    const pkgPath = path.join(pluginAbs, 'package.json');
    let rawPkgText: string;
    try {
      const pkgReal = await realpath(pkgPath);
      if (pkgReal !== pluginReal && !pkgReal.startsWith(`${pluginReal}${path.sep}`)) {
        throw new ContractError(
          `${where}.plugins[${JSON.stringify(pluginId)}].packageJson: path escapes plugin directory via symlink`,
        );
      }
      rawPkgText = await readFile(pkgReal, 'utf8');
    } catch (err) {
      if (err instanceof ContractError) throw err;
      continue;
    }
    const pkgJson = parseJsonText(rawPkgText, pkgPath, `plugin "${pluginId}" package.json`);
    if (!hasDualNamespaceFields(pkgJson)) {
      continue;
    }
    const parsed = parseDshDualNamespacePackage(
      pkgJson,
      `${where}.plugins[${JSON.stringify(pluginId)}].packageJson`,
    );
    const cordisPatchYamls: string[] = [];
    const patchRel = parsed.dsh?.bundle?.patch;
    if (patchRel !== undefined) {
      const patchList = Array.isArray(patchRel) ? patchRel : [patchRel];
      for (const rel of patchList) {
        const patchAbs = path.resolve(pluginAbs, rel);
        if (patchAbs !== pluginAbs && !patchAbs.startsWith(`${pluginAbs}${path.sep}`)) {
          throw new ContractError(
            `${where}.plugins[${JSON.stringify(pluginId)}].packageJson.dsh.bundle.patch: path escapes plugin directory`,
          );
        }
        let patchReal: string;
        try {
          patchReal = await realpath(patchAbs);
        } catch {
          throw new ContractError(
            `${where}.plugins[${JSON.stringify(pluginId)}].packageJson.dsh.bundle.patch: missing cordis.patch.yml at ${JSON.stringify(rel)}`,
          );
        }
        if (patchReal !== pluginReal && !patchReal.startsWith(`${pluginReal}${path.sep}`)) {
          throw new ContractError(
            `${where}.plugins[${JSON.stringify(pluginId)}].packageJson.dsh.bundle.patch: path escapes plugin directory via symlink`,
          );
        }
        let patchBytes: Buffer;
        try {
          patchBytes = await readFile(patchReal);
        } catch {
          throw new ContractError(
            `${where}.plugins[${JSON.stringify(pluginId)}].packageJson.dsh.bundle.patch: missing cordis.patch.yml at ${JSON.stringify(rel)}`,
          );
        }
        if (patchBytes.byteLength > MAX_CORDIS_PATCH_BYTES) {
          throw new ContractError(
            `${where}.plugins[${JSON.stringify(pluginId)}].packageJson.dsh.bundle.patch: cordis.patch.yml exceeds ${MAX_CORDIS_PATCH_BYTES} bytes limit`,
          );
        }
        try {
          cordisPatchYamls.push(UTF8_FATAL_DECODER.decode(patchBytes));
        } catch {
          throw new ContractError(
            `${where}.plugins[${JSON.stringify(pluginId)}].packageJson.dsh.bundle.patch: cordis.patch.yml must be valid UTF-8`,
          );
        }
      }
    }
    entries.push({
      pluginId,
      pluginDir: dir,
      packageJson: pkgJson,
      ...(cordisPatchYamls.length > 0 ? { cordisPatchYamls } : {}),
    });
  }

  return validateAssemblyDualNamespaces(entries, where);
}
