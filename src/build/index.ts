// Build layer: compose an app declaration plus local plugins into a
// content-addressed release — artifacts/<hex> files and a lock.json — inside a
// caller-provided workDir.
//
// Guarantees:
// - Every input is read, parsed and validated, and every artifact is produced
//   in memory, BEFORE anything is written. A failed build leaves no lock.json
//   (the runtime treats a workDir without a lock as "nothing to serve").
// - Artifact files are content-addressed: <hex> is the digest without the
//   "sha256:" prefix, and every written file is re-read and re-hashed against
//   the lock before the build reports success.
// - All paths are resolved to absolute form once at entry (anchored at the
//   process cwd, which callers are expected to run from the repository root);
//   bundling is additionally anchored at the absolute plugin directory via
//   esbuild's absWorkingDir, so output bytes never depend on where the build
//   was started.
// - Deterministic and portable: building the same *inputs* twice yields
//   identical digests and an identical releaseId — including from two
//   different checkouts at different absolute paths. The lock therefore never
//   records machine-local paths; where the plugin sources physically lived is
//   traced separately in build-info.json, which is written next to lock.json,
//   is not part of the lock and does not participate in any digest.
// - Never touches any database and never reads or writes .sqlite files.
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { version as ESBUILD_VERSION } from 'esbuild';

import {
  ContractError,
  digestOf,
  digestOfJson,
  parseAppDeclaration,
  parseBuildInfo,
  parseCompositionLock,
  parsePluginManifest,
} from '../contracts/index.js';
import type {
  AppDeclaration,
  AppPluginRef,
  ArtifactRecord,
  ArtifactRole,
  BuildInfo,
  CompositionLock,
  CompositionLockViewItem,
  CompositionLockViews,
  Digest,
  ExportKind,
  PluginManifest,
} from '../contracts/index.js';
import { bundleClient, bundleHost, bundleView } from './bundle.js';
import type { BundleContext } from './bundle.js';
import {
  injectClientScript,
  injectViewsManifest,
  insertAssembledMarker,
  validateShellHtml,
} from './shell.js';
import type { PublicViewManifest } from './shell.js';

/** Version of the esbuild bundler that buildApp records in build-info.json traces. */
export { ESBUILD_VERSION };

export interface BuildOptions {
  /** Path to the app declaration JSON (absolute, or relative to the cwd). */
  appJsonPath: string;
  /** Output directory, created if missing (absolute, or relative to the cwd). */
  workDir: string;
  /** plugin id -> directory containing that plugin's plugin.json. */
  pluginDirs: Record<string, string>;
}

export interface BuildResult {
  releaseId: Digest;
  lock: CompositionLock;
  /** The build-info trace written to workDir (trace only, outside the identity). */
  buildInfo: BuildInfo;
  workDir: string;
}

const DIGEST_PREFIX = 'sha256:';
const KERNEL_NAME = 'aiapp-core';

/** One selected export with everything needed to build it. */
interface SelectedExport {
  ref: AppPluginRef;
  name: string;
  kind: ExportKind;
  interfaceVersion?: number;
  pluginDir: string;
  entryAbs: string;
}

interface ResolvedPlugin {
  ref: AppPluginRef;
  manifest: PluginManifest;
  pluginDir: string;
  exports: SelectedExport[];
}

interface Selection {
  shells: SelectedExport[];
  clients: SelectedExport[];
  hosts: SelectedExport[];
  views: SelectedExport[];
}

/** An artifact produced in memory, pre-digest. */
interface ProducedArtifact {
  role: ArtifactRole;
  bytes: Buffer;
  mediaType: string;
}

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), '..', '..');

/** Build an app release from an app declaration and local plugin sources. */
export async function buildApp(opts: BuildOptions): Promise<BuildResult> {
  assertBuildOptions(opts);

  const appJsonAbs = path.resolve(opts.appJsonPath);
  const app = parseAppDeclaration(await readJsonFile(appJsonAbs, 'app declaration'));
  const workDir = path.resolve(opts.workDir);
  const kernelVersion = await readKernelVersion();

  // 1. Resolve plugins: mapping, manifest, selected exports, entry files.
  //    (Everything through step 5 runs before a single byte is written.)
  const plugins = await resolvePlugins(opts.pluginDirs, app);
  const selection = collectSelection(plugins);
  enforceSlotConstraints(app, selection, plugins);

  // 2. Shell: read raw bytes and enforce the static HTML constraints.
  const shell = selection.shells[0];
  if (shell === undefined) {
    // Unreachable: enforceSlotConstraints guarantees exactly one shell.
    throw new ContractError(`app "${app.id}": internal error, shell slot empty after validation`);
  }
  const shellBytes = await readFile(shell.entryAbs);
  const shellText = Buffer.from(shellBytes).toString('utf8');
  await validateShellHtml(shellText, {
    pluginId: shell.ref.id,
    pluginVersion: shell.ref.version,
    exportName: shell.name,
    sourcePath: shell.entryAbs,
    pluginDir: shell.pluginDir,
  });

  // 3. Client, host, and view bundles.
  const client = selection.clients[0];
  const clientBytes = client === undefined ? undefined : await bundleFor(client);
  const host = selection.hosts[0];
  const hostBytes = host === undefined ? undefined : await bundleFor(host);

  interface BundledView {
    id: string;
    label: string;
    selected: SelectedExport;
    bytes: Buffer;
    digest: Digest;
    hex: string;
  }
  const bundledViews: BundledView[] = [];
  if (app.views !== undefined) {
    for (const item of app.views.items) {
      const selected = selection.views.find(
        (v) => v.ref.id === item.plugin && v.name === item.export,
      );
      if (selected === undefined) {
        // Unreachable: enforceSlotConstraints verified every view item.
        throw new ContractError(
          `app "${app.id}": internal error, view "${item.id}" export missing after validation`,
        );
      }
      const bytes = await bundleFor(selected);
      const digest = digestOf(bytes);
      bundledViews.push({
        id: item.id,
        label: item.label,
        selected,
        bytes,
        digest,
        hex: hexOf(digest),
      });
    }
  }

  // 4. index.html: the assembled artifact. It is always the shell with the
  //    deterministic assembled-marker comment after the doctype — naming the
  //    shell-source digest, so the two artifacts can never share bytes — plus
  //    the public views manifest (when app.views is declared) and the client
  //    module script before </body> when a client is selected.
  const shellDigest = digestOf(shellBytes);
  const assembledMarker = `<!-- aiapp-core assembled from shell ${shellDigest} (kernel ${kernelVersion}) -->`;
  let assembledHtml = insertAssembledMarker(shellText, assembledMarker);
  if (app.views !== undefined) {
    const publicManifest: PublicViewManifest = {
      default: app.views.default,
      items: bundledViews.map((v) => ({
        id: v.id,
        label: v.label,
        url: `/assets/${v.hex}.js`,
      })),
    };
    assembledHtml = injectViewsManifest(assembledHtml, publicManifest, {
      pluginId: shell.ref.id,
      pluginVersion: shell.ref.version,
      exportName: shell.name,
      sourcePath: shell.entryAbs,
    });
  }
  let indexHtmlBytes: Buffer;
  if (client !== undefined && clientBytes !== undefined) {
    indexHtmlBytes = Buffer.from(
      injectClientScript(assembledHtml, hexOf(digestOf(clientBytes)), {
        pluginId: client.ref.id,
        pluginVersion: client.ref.version,
        exportName: client.name,
        sourcePath: client.entryAbs,
      }),
      'utf8',
    );
  } else {
    indexHtmlBytes = Buffer.from(assembledHtml, 'utf8');
  }

  // 5. Digest the artifacts, assemble the lock, compute the release id.
  const produced: ProducedArtifact[] = [
    { role: 'shell-source', bytes: shellBytes, mediaType: 'text/html' },
    { role: 'index-html', bytes: indexHtmlBytes, mediaType: 'text/html' },
  ];
  if (clientBytes !== undefined) {
    produced.push({ role: 'client-script', bytes: clientBytes, mediaType: 'text/javascript' });
  }
  if (hostBytes !== undefined) {
    produced.push({ role: 'host-module', bytes: hostBytes, mediaType: 'text/javascript' });
  }
  for (const v of bundledViews) {
    produced.push({
      role: `view-module:${v.id}`,
      bytes: v.bytes,
      mediaType: 'text/javascript',
    });
  }
  const withDigest = produced.map((p) => {
    const digest = digestOf(p.bytes);
    const record: ArtifactRecord = {
      role: p.role,
      digest,
      mediaType: p.mediaType,
      byteSize: p.bytes.byteLength,
    };
    return { record, bytes: p.bytes, hex: hexOf(digest) };
  });

  const hostInterfaceVersion = host === undefined ? null : (host.interfaceVersion ?? 1);
  const lockViews: CompositionLockViews | undefined =
    app.views === undefined
      ? undefined
      : {
          default: app.views.default,
          items: bundledViews.map(
            (v): CompositionLockViewItem => ({
              id: v.id,
              label: v.label,
              pluginId: v.selected.ref.id,
              pluginVersion: v.selected.ref.version,
              exportName: v.selected.name,
              role: `view-module:${v.id}`,
              digest: v.digest,
            }),
          ),
        };
  const lock: CompositionLock = {
    schemaVersion: 1,
    kernel: { name: KERNEL_NAME, version: kernelVersion },
    app: { id: app.id, environment: app.environment, domains: [...app.domains] },
    plugins: plugins.map((p) => ({
      id: p.ref.id,
      version: p.ref.version,
      source: { kind: 'local' as const },
      selectedExports: [...p.ref.exports],
    })),
    hostInterfaceVersion,
    artifacts: withDigest.map((p) => p.record),
    ...(lockViews !== undefined ? { views: lockViews } : {}),
  };
  // Invariant: never emit a lock the contract layer itself would reject.
  parseCompositionLock(lock);
  const releaseId = digestOfJson(lock);

  // Build-info trace: where the inputs physically lived during THIS build,
  // plus the bundler version that produced the artifacts (traceable source
  // identity, outside the content-derived release identity).
  // Trace only — never part of the lock, never part of any digest.
  const buildInfo: BuildInfo = {
    schemaVersion: 1,
    builtAt: new Date().toISOString(),
    pluginDirs: Object.fromEntries(plugins.map((p) => [p.ref.id, p.pluginDir])),
    kernelVersion,
    esbuildVersion: ESBUILD_VERSION,
  };
  // Invariant: never emit a trace the contract layer itself would reject.
  parseBuildInfo(buildInfo);

  // 6. Write artifacts (content-addressed), then the build-info trace, then
  //    lock.json as the commit point; finally re-read and re-hash every file
  //    against the lock.
  const artifactsDir = path.join(workDir, 'artifacts');
  try {
    await mkdir(artifactsDir, { recursive: true });
  } catch (error) {
    throw new ContractError(
      `cannot create workDir ${workDir}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  for (const p of withDigest) {
    await writeFile(path.join(artifactsDir, p.hex), p.bytes);
  }
  await writeFile(
    path.join(workDir, 'build-info.json'),
    `${JSON.stringify(buildInfo, null, 2)}\n`,
    'utf8',
  );
  await writeFile(path.join(workDir, 'lock.json'), `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
  await verifyWrittenArtifacts(artifactsDir, lock.artifacts);

  return { releaseId, lock, buildInfo, workDir };
}

/** Re-read every written artifact and re-hash it against the locked record. */
async function verifyWrittenArtifacts(
  artifactsDir: string,
  artifacts: ArtifactRecord[],
): Promise<void> {
  for (const artifact of artifacts) {
    const file = path.join(artifactsDir, hexOf(artifact.digest));
    const bytes = await readFile(file).catch(() => undefined);
    if (bytes === undefined) {
      throw new ContractError(
        `post-write verification failed: artifact for role ${artifact.role} is missing at ${file}`,
      );
    }
    const recomputed = digestOf(bytes);
    if (recomputed !== artifact.digest) {
      throw new ContractError(
        `post-write verification failed: role ${artifact.role} at ${file} hashes to ${recomputed} ` +
          `but the lock records ${artifact.digest}`,
      );
    }
    if (bytes.byteLength !== artifact.byteSize) {
      throw new ContractError(
        `post-write verification failed: role ${artifact.role} at ${file} has ${bytes.byteLength} bytes ` +
          `but the lock records ${artifact.byteSize}`,
      );
    }
  }
}

async function bundleFor(selected: SelectedExport): Promise<Buffer> {
  const ctx: BundleContext = {
    pluginId: selected.ref.id,
    pluginVersion: selected.ref.version,
    exportName: selected.name,
    entryAbs: selected.entryAbs,
  };
  const bytes =
    selected.kind === 'client'
      ? await bundleClient(selected.pluginDir, ctx)
      : selected.kind === 'view'
        ? await bundleView(selected.pluginDir, ctx)
        : await bundleHost(selected.pluginDir, ctx);
  return Buffer.from(bytes);
}

async function resolvePlugins(
  pluginDirs: Record<string, string>,
  app: AppDeclaration,
): Promise<ResolvedPlugin[]> {
  const resolved: ResolvedPlugin[] = [];
  for (const ref of app.plugins) {
    const dirSpec = pluginDirs[ref.id];
    if (typeof dirSpec !== 'string' || dirSpec.length === 0) {
      throw new ContractError(
        `plugin "${ref.id}" (version ${ref.version}): no source directory mapping in pluginDirs ` +
          `(expected pluginDirs["${ref.id}"] to point at the directory containing its plugin.json)`,
      );
    }
    const pluginDir = path.resolve(dirSpec);
    const manifestPath = path.join(pluginDir, 'plugin.json');
    const manifestText = await readFileOrContractError(
      manifestPath,
      `plugin "${ref.id}" (version ${ref.version}): cannot read plugin manifest`,
    );
    const manifest = parsePluginManifest(
      parseJsonText(manifestText, manifestPath, `plugin manifest of "${ref.id}" (version ${ref.version})`),
    );
    if (manifest.id !== ref.id) {
      throw new ContractError(
        `plugin id mismatch: app.json selects "${ref.id}" (version ${ref.version}) ` +
          `but ${manifestPath} declares id "${manifest.id}"`,
      );
    }
    if (manifest.version !== ref.version) {
      throw new ContractError(
        `plugin version mismatch: app.json selects "${ref.id}" version ${ref.version} ` +
          `but ${manifestPath} declares version "${manifest.version}"`,
      );
    }

    const exports: SelectedExport[] = [];
    for (const name of ref.exports) {
      const decl = manifest.exports[name];
      if (decl === undefined) {
        const declared = Object.keys(manifest.exports)
          .map((key) => `"${key}"`)
          .join(', ');
        throw new ContractError(
          `plugin "${ref.id}" (version ${ref.version}): app.json selects export "${name}" ` +
            `but plugin.json does not declare it (declared exports: ${declared.length > 0 ? declared : 'none'})`,
        );
      }
      const entryAbs = path.resolve(pluginDir, decl.entry);
      const st = await stat(entryAbs).catch(() => undefined);
      if (st === undefined || !st.isFile()) {
        throw new ContractError(
          `plugin "${ref.id}" (version ${ref.version}): export "${name}" entry does not exist ` +
            `(plugin.json entry: "${decl.entry}", resolved: ${entryAbs})`,
        );
      }
      exports.push({
        ref,
        name,
        kind: decl.kind,
        ...(decl.interfaceVersion !== undefined ? { interfaceVersion: decl.interfaceVersion } : {}),
        pluginDir,
        entryAbs,
      });
    }
    resolved.push({ ref, manifest, pluginDir, exports });
  }
  return resolved;
}

function collectSelection(plugins: ResolvedPlugin[]): Selection {
  const selection: Selection = { shells: [], clients: [], hosts: [], views: [] };
  for (const plugin of plugins) {
    for (const selected of plugin.exports) {
      if (selected.kind === 'shell') {
        selection.shells.push(selected);
      } else if (selected.kind === 'client') {
        selection.clients.push(selected);
      } else if (selected.kind === 'host') {
        selection.hosts.push(selected);
      } else {
        selection.views.push(selected);
      }
    }
  }
  return selection;
}

/**
 * Slot constraints. Each artifact role appears at most once in a lock, and the
 * runtime serves index/client/host by role lookup, so the composition may
 * select at most one export of each kind across all plugins. Shell is
 * additionally required (it is the base of the assembled index.html).
 *
 * When `kind === 'view'` exports are selected, `app.views` must be declared to
 * resolve the default root view and switchable view list; when `app.views` is
 * declared, exactly one `client` export is required and `app.views.items` must
 * match the selected `view` exports 1-to-1 (by plugin + export).
 */
function enforceSlotConstraints(
  app: AppDeclaration,
  selection: Selection,
  plugins: ResolvedPlugin[],
): void {
  if (selection.shells.length === 0) {
    throw new ContractError(
      `app "${app.id}": no selected export has kind "shell" — the shell slot is required for static assembly ` +
        `(select a shell export in app.json)`,
    );
  }
  if (selection.shells.length > 1) {
    throw new ContractError(slotConflictMessage(app.id, 'shell', selection.shells));
  }
  if (selection.clients.length > 1) {
    throw new ContractError(slotConflictMessage(app.id, 'client', selection.clients));
  }
  if (selection.hosts.length > 1) {
    throw new ContractError(slotConflictMessage(app.id, 'host', selection.hosts));
  }

  if (selection.views.length > 0 && app.views === undefined) {
    const list = selection.views
      .map((v) => `plugin "${v.ref.id}" (version ${v.ref.version}) export "${v.name}"`)
      .join('; ');
    throw new ContractError(
      `view slot conflict in app "${app.id}": ${selection.views.length} selected export(s) have kind "view" ` +
        `but app.json does not declare "views" (unresolved multi-view composition): ${list}`,
    );
  }

  if (app.views !== undefined) {
    if (selection.clients.length !== 1) {
      throw new ContractError(
        `app "${app.id}" declares "views" and therefore requires exactly 1 selected "client" export ` +
          `(got ${selection.clients.length})`,
      );
    }

    const pluginById = new Map(plugins.map((p) => [p.ref.id, p]));
    const referencedViews = new Set<string>();

    for (const item of app.views.items) {
      const plugin = pluginById.get(item.plugin);
      if (plugin === undefined) {
        throw new ContractError(
          `app "${app.id}" view "${item.id}": references plugin "${item.plugin}" export "${item.export}", ` +
            `which is not declared in app.json plugins`,
        );
      }
      const selected = plugin.exports.find((e) => e.name === item.export);
      if (selected === undefined) {
        const decl = plugin.manifest.exports[item.export];
        if (decl !== undefined) {
          throw new ContractError(
            `app "${app.id}" view "${item.id}": plugin "${plugin.ref.id}" (version ${plugin.ref.version}) ` +
              `declares export "${item.export}" (kind "${decl.kind}"), but it is not selected in app.json`,
          );
        }
        throw new ContractError(
          `app "${app.id}" view "${item.id}": plugin "${plugin.ref.id}" (version ${plugin.ref.version}) ` +
            `does not declare export "${item.export}"`,
        );
      }
      if (selected.kind !== 'view') {
        throw new ContractError(
          `app "${app.id}" view "${item.id}": plugin "${plugin.ref.id}" (version ${plugin.ref.version}) ` +
            `export "${item.export}" has kind "${selected.kind}", expected "view"`,
        );
      }
      referencedViews.add(`${item.plugin}\0${item.export}`);
    }

    for (const selected of selection.views) {
      if (!referencedViews.has(`${selected.ref.id}\0${selected.name}`)) {
        throw new ContractError(
          `app "${app.id}": selected view export "${selected.name}" of plugin "${selected.ref.id}" ` +
            `(version ${selected.ref.version}) is not referenced by any entry in app.views.items`,
        );
      }
    }
  }
}

function slotConflictMessage(appId: string, kind: ExportKind, selected: SelectedExport[]): string {
  const list = selected
    .map((s) => `plugin "${s.ref.id}" (version ${s.ref.version}) export "${s.name}" -> ${s.entryAbs}`)
    .join('; ');
  return (
    `${kind} slot conflict in app "${appId}": ${selected.length} selected exports have kind "${kind}" ` +
    `but each slot takes exactly one — make an explicit choice in app.json. Selected: ${list}`
  );
}

function assertBuildOptions(opts: BuildOptions): void {
  if (typeof opts !== 'object' || opts === null) {
    throw new ContractError('buildApp: options must be an object');
  }
  if (typeof opts.appJsonPath !== 'string' || opts.appJsonPath.length === 0) {
    throw new ContractError('buildApp: options.appJsonPath must be a non-empty string');
  }
  if (typeof opts.workDir !== 'string' || opts.workDir.length === 0) {
    throw new ContractError('buildApp: options.workDir must be a non-empty string');
  }
  if (typeof opts.pluginDirs !== 'object' || opts.pluginDirs === null || Array.isArray(opts.pluginDirs)) {
    throw new ContractError(
      'buildApp: options.pluginDirs must be an object mapping plugin id to plugin directory',
    );
  }
}

async function readJsonFile(file: string, what: string): Promise<unknown> {
  const text = await readFileOrContractError(file, `cannot read ${what}`);
  return parseJsonText(text, file, what);
}

function parseJsonText(text: string, file: string, what: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ContractError(`cannot parse ${what} (${file}) as JSON: ${reason}`);
  }
}

async function readFileOrContractError(file: string, intro: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ContractError(`${intro} at ${file}: ${reason}`);
  }
}

/**
 * Kernel version: the version field of the repository root package.json,
 * located relative to this module's own file so the value never depends on
 * the process cwd.
 */
async function readKernelVersion(): Promise<string> {
  const pkgPath = path.join(REPO_ROOT, 'package.json');
  const pkg = await readJsonFile(pkgPath, 'kernel package.json').catch(() => undefined);
  const version =
    typeof pkg === 'object' && pkg !== null ? (pkg as Record<string, unknown>).version : undefined;
  if (typeof version !== 'string' || version.length === 0) {
    throw new ContractError(`cannot determine kernel version: ${pkgPath} has no version field`);
  }
  return version;
}

function hexOf(digest: Digest): string {
  return digest.slice(DIGEST_PREFIX.length);
}
