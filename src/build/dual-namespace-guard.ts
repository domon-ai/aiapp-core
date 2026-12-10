import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import {
  assertDshProfileExcludesBuildPlugins,
  parseDshDualNamespacePackage,
  type ParsedDualNamespacePackage,
} from '../contracts/dsh-dual-namespace.js';
import { ContractError } from '../contracts/errors.js';
import type { PluginManifest } from '../contracts/types.js';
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
  readonly manifests: ReadonlyMap<string, PluginManifest>;
}

const MAX_CORDIS_PATCH_BYTES = 64 * 1024;
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
const YAML_FORBIDDEN_CONTROL_RE = /[\x00-\x08\x09\x0b\x0c\x0e-\x1f\x7f]/;

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && Reflect.get(err, 'code') === 'ENOENT';
}

function hasSafeInlineInsertValue(rawRest: string): boolean {
  const trimmed = rawRest.trim();
  if (trimmed.length === 0 || trimmed.startsWith('#')) return true;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let depth = 0;
    let quote: '"' | "'" | null = null;
    let escaped = false;
    let closedAt = -1;
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!;
      if (quote !== null) {
        if (quote === '"' && escaped) {
          escaped = false;
          continue;
        }
        if (quote === '"' && ch === '\\') {
          escaped = true;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '{' || ch === '[') {
        depth += 1;
      } else if (ch === '}' || ch === ']') {
        depth -= 1;
        if (depth < 0) return false;
        if (depth === 0) {
          closedAt = i;
          break;
        }
      }
    }
    if (quote !== null || depth !== 0 || closedAt === -1) return false;
    const trailing = trimmed.slice(closedAt + 1).trim();
    return trailing.length === 0 || trailing.startsWith('#');
  }
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    return true;
  }
  return !trimmed.includes(',') && !trimmed.includes('}') && !trimmed.includes(']');
}

function isInsertOnlyCordisPatch(yamlText: string): boolean {
  if (YAML_FORBIDDEN_CONTROL_RE.test(yamlText)) {
    return false;
  }
  const lines = yamlText.split(/\r?\n/);
  let currentInsertCol: number | null = null;
  let insertCount = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      const match = /^(-\s+)insert\s*:(.*)$/.exec(line);
      if (match === null) {
        return false;
      }
      if (!hasSafeInlineInsertValue(match[2] ?? '')) {
        return false;
      }
      currentInsertCol = (match[1] ?? '').length;
      insertCount += 1;
      continue;
    }
    if (currentInsertCol === null || indent <= currentInsertCol) {
      return false;
    }
  }
  return insertCount > 0;
}

function hasDualNamespaceFields(packageJson: unknown): boolean {
  if (typeof packageJson !== 'object' || packageJson === null || Array.isArray(packageJson)) {
    return false;
  }
  return Object.hasOwn(packageJson, 'dsh') || Object.hasOwn(packageJson, 'aiapp');
}

function collectPatchYamlTexts(entry: AssemblyDualNamespaceEntry): string[] {
  const out: string[] = [];
  if (entry.cordisPatchYamls !== undefined) {
    out.push(...entry.cordisPatchYamls);
  }
  if (entry.cordisPatchYaml !== undefined) {
    out.push(entry.cordisPatchYaml);
  }
  return out;
}

export function validateAssemblyDualNamespaces(
  entries: readonly AssemblyDualNamespaceEntry[],
  where = 'buildAssembly',
): ValidatedAssemblyDualNamespaces {
  const parsedList: Array<{ readonly pluginId: string; readonly parsed: ParsedDualNamespacePackage }> = [];
  const seenPluginIds = new Set<string>();
  const catalogByName = new Map<string, ParsedDualNamespacePackage>();
  const manifests = new Map<string, PluginManifest>();

  const registerCatalogIdentifier = (
    identifier: string,
    parsed: ParsedDualNamespacePackage,
    entryWhere: string,
  ): void => {
    const existing = catalogByName.get(identifier);
    if (existing !== undefined && existing !== parsed) {
      throw new ContractError(
        `${entryWhere}: duplicate dual-namespace identifier ${JSON.stringify(identifier)} collides with existing package ${JSON.stringify(existing.name)}`,
      );
    }
    catalogByName.set(identifier, parsed);
  };

  for (const entry of entries) {
    if (seenPluginIds.has(entry.pluginId)) {
      throw new ContractError(
        `${where}.plugins[${JSON.stringify(entry.pluginId)}]: duplicate pluginId in assembly`,
      );
    }
    seenPluginIds.add(entry.pluginId);

    if (!hasDualNamespaceFields(entry.packageJson)) {
      continue;
    }
    const entryWhere = `${where}.plugins[${JSON.stringify(entry.pluginId)}].packageJson`;
    const parsed = parseDshDualNamespacePackage(entry.packageJson, entryWhere);
    parsedList.push({ pluginId: entry.pluginId, parsed });
    if (parsed.manifest !== undefined) manifests.set(entry.pluginId, parsed.manifest);
    registerCatalogIdentifier(entry.pluginId, parsed, entryWhere);
    if (parsed.name.length > 0) {
      registerCatalogIdentifier(parsed.name, parsed, entryWhere);
    }

    const yamlTexts = collectPatchYamlTexts(entry);
    if (parsed.aiapp?.phase === 'build' && yamlTexts.length > 0) {
      throw new ContractError(
        `${entryWhere}: build-phase package ${JSON.stringify(parsed.name)} must not supply cordis.patch.yml`,
      );
    }

    if (parsed.dsh?.bundle !== undefined) {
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
    if (parsed.dsh?.client?.inject !== undefined) {
      for (const [idx, targetName] of parsed.dsh.client.inject.entries()) {
        const target = catalogByName.get(targetName);
        if (target?.kind === 'aiapp-build') {
          throw new ContractError(
            `${where}.plugins[${JSON.stringify(pluginId)}].packageJson.dsh.client.inject[${idx}]: ` +
              `DSH client must not inject pure build-phase package ${JSON.stringify(targetName)}`,
          );
        }
      }
    }
  }

  return {
    packages: new Map(parsedList.map((item) => [item.pluginId, item.parsed])),
    manifests,
  };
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
    const pkgWhere = `${where}.plugins[${JSON.stringify(pluginId)}].packageJson`;

    let pkgLstat;
    try {
      pkgLstat = await lstat(pkgPath);
    } catch (err) {
      if (isEnoent(err)) {
        continue;
      }
      throw new ContractError(`${pkgWhere}: unable to inspect package.json`);
    }

    let pkgReal: string;
    try {
      pkgReal = await realpath(pkgPath);
    } catch {
      throw new ContractError(
        `${pkgWhere}: package.json symlink target is missing or unreadable`,
      );
    }
    if (pkgReal !== pluginReal && !pkgReal.startsWith(`${pluginReal}${path.sep}`)) {
      throw new ContractError(
        `${pkgWhere}: path escapes plugin directory via symlink`,
      );
    }
    const pkgTargetStat = pkgLstat.isSymbolicLink() ? await stat(pkgReal) : pkgLstat;
    if (!pkgTargetStat.isFile()) {
      throw new ContractError(`${pkgWhere}: package.json must be a regular file`);
    }
    const rawPkgText = await readFile(pkgReal, 'utf8');
    const pkgJson = parseJsonText(rawPkgText, pkgPath, `plugin "${pluginId}" package.json`);
    if (!hasDualNamespaceFields(pkgJson)) {
      continue;
    }
    const parsed = parseDshDualNamespacePackage(pkgJson, pkgWhere);
    const cordisPatchYamls: string[] = [];
    const patchRel = parsed.dsh?.bundle?.patch;
    if (patchRel !== undefined) {
      const patchList = Array.isArray(patchRel) ? patchRel : [patchRel];
      for (const rel of patchList) {
        const patchAbs = path.resolve(pluginAbs, rel);
        if (patchAbs !== pluginAbs && !patchAbs.startsWith(`${pluginAbs}${path.sep}`)) {
          throw new ContractError(
            `${pkgWhere}.dsh.bundle.patch: path escapes plugin directory`,
          );
        }
        let patchReal: string;
        try {
          patchReal = await realpath(patchAbs);
        } catch {
          throw new ContractError(
            `${pkgWhere}.dsh.bundle.patch: missing cordis.patch.yml at ${JSON.stringify(rel)}`,
          );
        }
        if (patchReal !== pluginReal && !patchReal.startsWith(`${pluginReal}${path.sep}`)) {
          throw new ContractError(
            `${pkgWhere}.dsh.bundle.patch: path escapes plugin directory via symlink`,
          );
        }
        let patchStat;
        try {
          patchStat = await stat(patchReal);
        } catch {
          throw new ContractError(
            `${pkgWhere}.dsh.bundle.patch: missing cordis.patch.yml at ${JSON.stringify(rel)}`,
          );
        }
        if (!patchStat.isFile()) {
          throw new ContractError(
            `${pkgWhere}.dsh.bundle.patch: cordis.patch.yml at ${JSON.stringify(rel)} must be a regular file`,
          );
        }
        if (patchStat.size > MAX_CORDIS_PATCH_BYTES) {
          throw new ContractError(
            `${pkgWhere}.dsh.bundle.patch: cordis.patch.yml exceeds ${MAX_CORDIS_PATCH_BYTES} bytes limit`,
          );
        }
        let patchBytes: Buffer;
        try {
          patchBytes = await readFile(patchReal);
        } catch {
          throw new ContractError(
            `${pkgWhere}.dsh.bundle.patch: missing cordis.patch.yml at ${JSON.stringify(rel)}`,
          );
        }
        if (patchBytes.byteLength > MAX_CORDIS_PATCH_BYTES) {
          throw new ContractError(
            `${pkgWhere}.dsh.bundle.patch: cordis.patch.yml exceeds ${MAX_CORDIS_PATCH_BYTES} bytes limit`,
          );
        }
        try {
          cordisPatchYamls.push(UTF8_FATAL_DECODER.decode(patchBytes));
        } catch {
          throw new ContractError(
            `${pkgWhere}.dsh.bundle.patch: cordis.patch.yml must be valid UTF-8`,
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
