// Standalone, zero-account, zero-deployment dual-entry demo for `examples/public-detail`.
//
// Runs end-to-end from an empty temp directory with a pinned DSH minimal kernel base:
//   empty workDir -> prepareDshKernel & verifyExecutionTarget (cloudflare-workers) ->
//   buildApp (with locked dshKernelBase) -> initHello (dual origins) ->
//   launchDev -> verify GET /detail & GET / (byte-identical across both entries, exact full
//   canonical URLs `<primaryOrigin>/detail` and `<primaryOrigin>/`, zero host loads/dispatches) ->
//   verify GET /sitemap.xml (primary entry only) -> verify unknown path 404 -> optional single
//   POST /host/greet dispatch verified against response `dshKernel`, `KernelIdentity`, and
//   independent LOADER.get module SHA-256 digests.
//
// Usage:
//   tsx examples/public-detail/demo.ts [options]
//
// Options:
//   --work-dir <dir>     Working directory (empty unless --allow-existing; default: auto-created
//                        temp subdir). All run outputs are staged inside a private per-run
//                        subdirectory so pre-existing files (including app.json) are never overwritten.
//   --allow-existing     Allow reusing a non-empty --work-dir (existing files are never modified or deleted)
//   --ports <p1,p2>      Two explicit loopback ports (default: two ephemeral free ports)
//   --serve              Keep both entry servers running after verification (Ctrl-C to stop)
//   --no-host-check      Skip optional POST /host/greet DSH contrast dispatch
//   --print-commands     Print equivalent step-by-step shell commands
//   --json               Print structured JSON summary
//   --keep               Keep auto-created temp workDir (or failed private run subdir) on exit (overridden by --cleanup)
//   --cleanup            Remove only this run's owned temp directory / private run subdirectory on exit;
//                        never modifies or recursively removes an explicit --work-dir or its existing files
//                        (ignored with --serve)
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../../src/build/index.js';
import {
  computeModuleGraphDigest,
  parseAppDeclaration,
  verifyExecutionModulesAgainstIdentity,
} from '../../src/contracts/index.js';
import type {
  Digest,
  DshKernelPin,
  KernelExecutionModule,
  KernelIdentity,
  KernelModuleRole,
} from '../../src/contracts/index.js';
import {
  initHello,
  prepareDshKernel,
  readDshKernelBase,
  readVendorKernelManifest,
  verifyExecutionTarget,
} from '../../src/control/index.js';
import { launchDev } from '../../src/launcher/index.js';
import {
  getLastLoaderDispatchSample,
  resetLastLoaderDispatchSample,
} from '../../src/runtime/execute.js';

const LINK_CANONICAL_RE = /<([^>]+)>\s*;\s*rel="canonical"/i;
const LOC_TAG_RE = /<loc>([^<]+)<\/loc>/g;
const TITLE_TAG_RE = /<title>([^<]+)<\/title>/i;
const H1_TAG_RE = /<h1[^>]*>([^<]+)<\/h1>/i;
const TEMP_DIR_PREFIX = 'aiapp-public-detail-';
const PRIVATE_RUN_SUBDIR_PREFIX = '.aiapp-public-detail-run-';
const RUN_MARKER_OWNER = 'examples/public-detail/demo.ts';
const RUN_MARKER_FILENAME = '.aiapp-public-detail-run-marker.json';

interface PreparedWorkDir {
  /** Isolated directory where this run stages app.json, db.sqlite, artifacts, and kernels. */
  workDir: string;
  /** Caller-supplied --work-dir parent, or null when auto-created under os.tmpdir(). */
  requestedWorkDir: string | null;
  runId: string;
  markerPath: string;
  /** True only when `workDir` was auto-created under os.tmpdir() (no --work-dir given). */
  ownedTempDir: boolean;
  /** True whenever `workDir` is a fresh private directory created exclusively by this run. */
  ownedRunSubdir: boolean;
  /** True when an explicit --work-dir already existed before this run started. */
  existedBefore: boolean;
}

interface RunMarkerPayload {
  owner: string;
  runId: string;
  ownedTempDir: boolean;
  ownedRunSubdir: boolean;
  existedBefore: boolean;
  requestedWorkDir: string | null;
  workDir: string;
  createdAt: string;
}

interface CliOptions {
  workDir?: string;
  allowExisting: boolean;
  ports?: [number, number];
  serve: boolean;
  hostCheck: boolean;
  printCommands: boolean;
  json: boolean;
  keep: boolean;
  cleanup: boolean;
}

interface PageProbe {
  url: string;
  status: number;
  contentType: string;
  canonicalHeader: string | null;
  canonicalUrl: string | null;
  byteSize: number;
  sha256: string;
  title: string | null;
  heading: string | null;
  excerpt: string;
}

interface EntryReport {
  role: 'primary (canonical)' | 'secondary';
  origin: string;
  root: PageProbe;
  detail: PageProbe;
  sitemapStatus: number;
  sitemapLocs: string[];
}

interface DshKernelResponseField {
  upstreamTag?: unknown;
  version?: unknown;
  commit?: unknown;
  pluginInterfaceVersion?: unknown;
  runtimeArtifactSha256?: unknown;
  executedKernelSha256?: unknown;
  executedKernelByteSize?: unknown;
  sourceArtifactSha256?: unknown;
  moduleGraphDigest?: unknown;
  adapterGraphDigest?: unknown;
  transformedForWorkerd?: unknown;
  targetTransforms?: unknown;
  loaderActive?: unknown;
  finalModules?: unknown;
}

interface DemoReport {
  appId: string;
  releaseId: string;
  artifactRoles: string[];
  dshKernelPin: DshKernelPin;
  canonicalOrigin: string | null;
  workDir: string;
  workDirOwnership: {
    requestedWorkDir: string | null;
    ownedTempDir: boolean;
    ownedRunSubdir: boolean;
    existedBefore: boolean;
    runMarkerFile: string;
    cleanupActionOnExit: 'remove-owned-temp-dir' | 'remove-private-run-subdir' | 'preserve';
  };
  entries: EntryReport[];
  checks: {
    detailSameBytes: boolean;
    detailSameCanonical: boolean;
    detailZeroHostDispatch: boolean;
    rootOkBothEntries: boolean;
    rootZeroHostDispatch: boolean;
    sitemapPrimaryOnly: boolean;
    unknownPath404: boolean;
    hostContrastDispatched: boolean | null;
    hostContrastDshVerified: boolean | null;
  };
  hostContrast: {
    endpoint: string;
    status: number;
    message: string;
    loaderGetsAfter: number;
    loaderBindsAfter: number;
    businessDispatchesAfter: number;
    unregisteredRejectsAfter: number;
    dshKernel: {
      upstreamTag: string;
      version: string;
      commit: string;
      pluginInterfaceVersion: number;
      loaderActive: boolean;
      transformedForWorkerd: boolean;
      sourceArtifactSha256: Digest;
      executedKernelSha256: Digest;
      executedKernelByteSize: number;
      moduleGraphDigest: Digest;
      adapterGraphDigest: Digest;
    };
    independentAudit: {
      registeredTargetExecSha256: Digest;
      independentDiskTargetSha256: Digest;
      independentLoaderKernelSha256: Digest;
      independentLoaderHostSha256: Digest;
      lockHostModuleSha256: Digest;
      verifiedKernelIdentityGraphDigest: Digest;
      verifiedInGateway: boolean;
      sdkDigestDistinct: boolean;
    };
  } | null;
}

function usage(): never {
  console.error(
    'usage: tsx examples/public-detail/demo.ts [options]\n' +
      '  --work-dir <dir>     Working directory (empty unless --allow-existing; default: auto-created temp subdir).\n' +
      '                       All run outputs are isolated in a private per-run subdir so existing files (e.g. app.json) are never overwritten\n' +
      '  --allow-existing     Allow reusing a non-empty --work-dir (existing files are never modified or deleted)\n' +
      '  --ports <p1,p2>      Two explicit loopback ports (default: two free ports)\n' +
      '  --serve              Keep both servers running after verification\n' +
      '  --no-host-check      Skip optional POST /host/greet DSH contrast dispatch\n' +
      '  --print-commands     Print equivalent step-by-step shell commands\n' +
      '  --json               Print structured JSON summary\n' +
      '  --keep               Keep auto-created temp workDir (or failed private run subdir) on exit (overridden by --cleanup)\n' +
      '  --cleanup            Remove only this run\'s owned temp dir / private run subdir on exit;\n' +
      '                       never modifies or recursively deletes an explicit --work-dir or its existing files\n' +
      '                       (ignored with --serve)',
  );
  process.exit(2);
}

function parsePorts(raw: string | undefined): [number, number] {
  if (raw === undefined) {
    throw new Error('--ports expects two comma-separated port numbers, e.g. --ports 8787,8788');
  }
  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length !== 2 || parts.some((p) => !/^\d+$/.test(p))) {
    throw new Error('--ports expects exactly two comma-separated integer port numbers');
  }
  const p1 = Number(parts[0]);
  const p2 = Number(parts[1]);
  if (p1 < 1 || p1 > 65535 || p2 < 1 || p2 > 65535 || p1 === p2) {
    throw new Error('--ports expects two distinct ports in 1..65535');
  }
  return [p1, p2];
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    allowExisting: false,
    serve: false,
    hostCheck: true,
    printCommands: false,
    json: false,
    keep: false,
    cleanup: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      usage();
    } else if (arg === '--work-dir') {
      const value = argv[++i];
      if (!value) throw new Error('--work-dir expects a directory path');
      opts.workDir = resolve(value);
    } else if (arg === '--allow-existing') {
      opts.allowExisting = true;
    } else if (arg === '--ports') {
      opts.ports = parsePorts(argv[++i]);
    } else if (arg === '--serve') {
      opts.serve = true;
    } else if (arg === '--no-host-check') {
      opts.hostCheck = false;
    } else if (arg === '--print-commands') {
      opts.printCommands = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--keep') {
      opts.keep = true;
    } else if (arg === '--cleanup') {
      opts.cleanup = true;
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return opts;
}

async function pickFreePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = net.createServer();
    server.unref();
    server.on('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => rejectPort(new Error('failed to resolve ephemeral loopback port')));
        return;
      }
      const { port } = address;
      server.close(() => resolvePort(port));
    });
  });
}

async function pickTwoDistinctFreePorts(): Promise<[number, number]> {
  const first = await pickFreePort();
  for (let attempt = 0; attempt < 8; attempt++) {
    const second = await pickFreePort();
    if (second !== first) return [first, second];
  }
  throw new Error('failed to allocate two distinct ephemeral loopback ports');
}

function prepareWorkDir(workDirOpt: string | undefined, allowExisting: boolean): PreparedWorkDir {
  const runId = randomBytes(8).toString('hex');
  if (workDirOpt === undefined) {
    const workDir = resolve(mkdtempSync(join(tmpdir(), TEMP_DIR_PREFIX)));
    const markerPath = join(workDir, RUN_MARKER_FILENAME);
    const marker: RunMarkerPayload = {
      owner: RUN_MARKER_OWNER,
      runId,
      ownedTempDir: true,
      ownedRunSubdir: true,
      existedBefore: false,
      requestedWorkDir: null,
      workDir,
      createdAt: new Date().toISOString(),
    };
    writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
    return {
      workDir,
      requestedWorkDir: null,
      runId,
      markerPath,
      ownedTempDir: true,
      ownedRunSubdir: true,
      existedBefore: false,
    };
  }

  const resolvedParent = resolve(workDirOpt);
  const existedBefore = existsSync(resolvedParent);
  if (existedBefore) {
    if (!statSync(resolvedParent).isDirectory()) {
      throw new Error(`workDir ${resolvedParent} exists and is not a directory`);
    }
    const entries = readdirSync(resolvedParent);
    if (entries.length > 0 && !allowExisting) {
      throw new Error(
        `workDir ${resolvedParent} is not empty (${entries.length} entries); pass an empty directory or --allow-existing`,
      );
    }
  } else {
    mkdirSync(resolvedParent, { recursive: true });
  }

  // Always isolate this run's staged files (app.json, db.sqlite, artifacts, kernels, lock.json)
  // inside a fresh OS-exclusive private subdirectory so existing caller files (including app.json)
  // in --work-dir are NEVER overwritten and --cleanup only removes this run's own private subdir.
  const runDir = resolve(mkdtempSync(join(resolvedParent, PRIVATE_RUN_SUBDIR_PREFIX)));
  const markerPath = join(runDir, RUN_MARKER_FILENAME);
  const marker: RunMarkerPayload = {
    owner: RUN_MARKER_OWNER,
    runId,
    ownedTempDir: false,
    ownedRunSubdir: true,
    existedBefore,
    requestedWorkDir: resolvedParent,
    workDir: runDir,
    createdAt: new Date().toISOString(),
  };
  writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
  return {
    workDir: runDir,
    requestedWorkDir: resolvedParent,
    runId,
    markerPath,
    ownedTempDir: false,
    ownedRunSubdir: true,
    existedBefore,
  };
}

function readVerifiedRunMarker(prepared: PreparedWorkDir): RunMarkerPayload | null {
  if (!existsSync(prepared.markerPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(prepared.markerPath, 'utf8')) as Partial<RunMarkerPayload>;
    if (
      parsed.owner === RUN_MARKER_OWNER &&
      parsed.runId === prepared.runId &&
      parsed.ownedTempDir === prepared.ownedTempDir &&
      parsed.ownedRunSubdir === prepared.ownedRunSubdir &&
      parsed.requestedWorkDir === prepared.requestedWorkDir &&
      parsed.workDir === prepared.workDir
    ) {
      return parsed as RunMarkerPayload;
    }
    return null;
  } catch {
    return null;
  }
}

function determineCleanupAction(
  prepared: PreparedWorkDir,
  opts: Pick<CliOptions, 'serve' | 'keep' | 'cleanup'>,
  runSucceeded: boolean,
): 'remove-owned-temp-dir' | 'remove-private-run-subdir' | 'preserve' {
  if (opts.serve) return 'preserve';
  if (prepared.ownedTempDir) {
    return opts.cleanup || !opts.keep ? 'remove-owned-temp-dir' : 'preserve';
  }
  if (opts.cleanup || (!runSucceeded && !opts.keep)) {
    return 'remove-private-run-subdir';
  }
  return 'preserve';
}

function cleanupWorkDir(
  prepared: PreparedWorkDir,
  opts: Pick<CliOptions, 'serve' | 'keep' | 'cleanup'>,
  shouldKeepServing: boolean,
  runSucceeded: boolean,
): void {
  if (shouldKeepServing) return;
  const action = determineCleanupAction(prepared, opts, runSucceeded);
  if (action === 'preserve') return;

  const verifiedMarker = readVerifiedRunMarker(prepared);
  if (verifiedMarker === null) return;

  if (action === 'remove-owned-temp-dir') {
    // Defense-in-depth: only recursively remove a temp subdir created by THIS run under os.tmpdir().
    const tmpRoot = resolve(tmpdir());
    const tmpRootWithSep = tmpRoot.endsWith(sep) ? tmpRoot : `${tmpRoot}${sep}`;
    const isOwnedTempSubdir =
      prepared.ownedTempDir &&
      prepared.ownedRunSubdir &&
      prepared.requestedWorkDir === null &&
      !prepared.existedBefore &&
      verifiedMarker.ownedTempDir === true &&
      prepared.workDir.startsWith(tmpRootWithSep) &&
      basename(prepared.workDir).startsWith(TEMP_DIR_PREFIX);
    if (isOwnedTempSubdir) {
      rmSync(prepared.workDir, { recursive: true, force: true });
    }
    return;
  }

  // Explicit --work-dir: NEVER recursively remove requestedWorkDir or touch any sibling file;
  // only remove THIS run's exclusive private subdirectory inside requestedWorkDir.
  const isOwnedPrivateRunSubdir =
    !prepared.ownedTempDir &&
    prepared.ownedRunSubdir &&
    prepared.requestedWorkDir !== null &&
    prepared.workDir !== prepared.requestedWorkDir &&
    dirname(prepared.workDir) === prepared.requestedWorkDir &&
    basename(prepared.workDir).startsWith(PRIVATE_RUN_SUBDIR_PREFIX) &&
    verifiedMarker.ownedRunSubdir === true &&
    verifiedMarker.requestedWorkDir === prepared.requestedWorkDir;
  if (isOwnedPrivateRunSubdir) {
    rmSync(prepared.workDir, { recursive: true, force: true });
  }
}

function sha256Bytes(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function parseCanonicalUrl(linkHeader: string | null): string | null {
  if (linkHeader === null) return null;
  const match = LINK_CANONICAL_RE.exec(linkHeader);
  return match?.[1] ?? null;
}

function extractExcerpt(html: string): string {
  const withoutStyle = html.replace(/<style[\s\S]*?<\/style>/gi, ' ');
  const text = withoutStyle
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 140 ? `${text.slice(0, 137)}...` : text;
}

function extractSitemapLocs(xml: string): string[] {
  const locs: string[] = [];
  for (const match of xml.matchAll(LOC_TAG_RE)) {
    const loc = match[1]?.trim();
    if (loc) locs.push(loc);
  }
  return locs;
}

async function probeHtmlPage(url: string): Promise<{ probe: PageProbe; bytes: Buffer }> {
  const res = await fetch(url);
  const bytes = Buffer.from(await res.arrayBuffer());
  const html = bytes.toString('utf8');
  const canonicalHeader = res.headers.get('link');
  const titleMatch = TITLE_TAG_RE.exec(html);
  const h1Match = H1_TAG_RE.exec(html);
  return {
    bytes,
    probe: {
      url,
      status: res.status,
      contentType: res.headers.get('content-type') ?? '',
      canonicalHeader,
      canonicalUrl: parseCanonicalUrl(canonicalHeader),
      byteSize: bytes.byteLength,
      sha256: sha256Bytes(bytes),
      title: titleMatch?.[1]?.trim() ?? null,
      heading: h1Match?.[1]?.trim() ?? null,
      excerpt: extractExcerpt(html),
    },
  };
}

function assertCondition(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`verification failed: ${message}`);
  }
}

function printStepCommands(): void {
  console.log('# Equivalent copy-pasteable commands (default ports 8787,8788):');
  console.log(
    'pnpm exec tsx scripts/kernel-admin.ts .local/public-detail/db.sqlite .local/public-detail prepare --version 0.2.2-rc.4',
  );
  console.log(
    'pnpm exec tsx scripts/build.ts examples/public-detail/app.json .local/public-detail --plugin pd-plugin=examples/public-detail/plugin --catalog .local/public-detail/db.sqlite',
  );
  console.log(
    'pnpm exec tsx scripts/db-init.ts .local/public-detail/db.sqlite .local/public-detail --origins config/local-origins.json',
  );
  console.log(
    'pnpm exec tsx scripts/dev.ts .local/public-detail/db.sqlite .local/public-detail --ports 8787,8788',
  );
  console.log('curl -i http://127.0.0.1:8787/detail');
  console.log('curl -i http://127.0.0.1:8788/detail');
  console.log('curl -sS http://127.0.0.1:8787/sitemap.xml');
  console.log('');
}

function renderHumanReport(report: DemoReport): void {
  console.log(`Public Detail Showcase demo ok`);
  console.log(`  app:             ${report.appId}`);
  console.log(`  releaseId:       ${report.releaseId}`);
  console.log(`  artifacts:       ${report.artifactRoles.join(', ')}`);
  console.log(
    `  dshKernelPin:    ${report.dshKernelPin.upstreamTag} (${report.dshKernelPin.commit.slice(0, 12)}, base=${report.dshKernelPin.runtimeArtifactSha256.slice(0, 19)}...)`,
  );
  console.log(`  canonicalOrigin: ${report.canonicalOrigin ?? '(none)'}`);
  if (report.workDirOwnership.requestedWorkDir !== null) {
    console.log(`  requestedDir:    ${report.workDirOwnership.requestedWorkDir} (untouched)`);
  }
  console.log(`  workDir:         ${report.workDir}`);
  console.log('');
  for (const entry of report.entries) {
    console.log(`[${entry.role}] ${entry.origin}`);
    console.log(
      `  GET /        -> ${entry.root.status} | canonical=${entry.root.canonicalUrl ?? '(none)'} | ${entry.root.byteSize}B | ${entry.root.sha256.slice(0, 19)}...`,
    );
    console.log(`                  summary: ${entry.root.heading ?? entry.root.title ?? entry.root.excerpt}`);
    console.log(
      `  GET /detail  -> ${entry.detail.status} | canonical=${entry.detail.canonicalUrl ?? '(none)'} | ${entry.detail.byteSize}B | ${entry.detail.sha256.slice(0, 19)}...`,
    );
    console.log(`                  summary: ${entry.detail.excerpt}`);
    console.log(
      `  GET /sitemap.xml -> ${entry.sitemapStatus} | locs=[${entry.sitemapLocs.join(', ')}]`,
    );
  }
  console.log('');
  console.log('Checks:');
  console.log(`  /detail byte-identical across both entries: ${report.checks.detailSameBytes}`);
  console.log(`  /detail canonical points to primary entry:  ${report.checks.detailSameCanonical}`);
  console.log(`  /detail zero host loads/dispatches:         ${report.checks.detailZeroHostDispatch}`);
  console.log(`  / returns 200 on both entries:              ${report.checks.rootOkBothEntries}`);
  console.log(`  / cold-open zero host loads/dispatches:     ${report.checks.rootZeroHostDispatch}`);
  console.log(`  /sitemap.xml lists primary entry only:      ${report.checks.sitemapPrimaryOnly}`);
  console.log(`  unknown path returns 404:                   ${report.checks.unknownPath404}`);
  if (report.hostContrast !== null) {
    console.log(`  DSH host dispatch + digest audit verified:  ${report.checks.hostContrastDshVerified}`);
    console.log(
      `  host contrast (${report.hostContrast.endpoint}): ${report.hostContrast.status} "${report.hostContrast.message}" ` +
        `(loaderGets=${report.hostContrast.loaderGetsAfter}, loaderBinds=${report.hostContrast.loaderBindsAfter}, businessDispatches=${report.hostContrast.businessDispatchesAfter})`,
    );
    console.log(
      `    dshKernel:     ${report.hostContrast.dshKernel.upstreamTag} loaderActive=${report.hostContrast.dshKernel.loaderActive} ` +
        `exec=${report.hostContrast.dshKernel.executedKernelSha256.slice(0, 19)}... ` +
        `graph=${report.hostContrast.dshKernel.moduleGraphDigest.slice(0, 19)}...`,
    );
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const exampleDir = dirname(fileURLToPath(import.meta.url));
  const sourceAppJsonPath = join(exampleDir, 'app.json');
  const pluginDir = join(exampleDir, 'plugin');

  if (opts.printCommands && !opts.json) {
    printStepCommands();
  }

  const preparedWorkDir = prepareWorkDir(opts.workDir, opts.allowExisting);
  const { workDir } = preparedWorkDir;
  let launched: Awaited<ReturnType<typeof launchDev>> | undefined;
  let shouldKeepServing = false;
  let runSucceeded = false;

  try {
    const ports = opts.ports ?? (await pickTwoDistinctFreePorts());
    const origins: [string, string] = [
      `http://127.0.0.1:${ports[0]}`,
      `http://127.0.0.1:${ports[1]}`,
    ];

    // Stage a copy of examples/public-detail/app.json bound to the selected loopback ports
    // so the checked-in template remains untouched while buildApp/initHello run against real origins.
    const baseApp = JSON.parse(readFileSync(sourceAppJsonPath, 'utf8')) as Record<string, unknown>;
    const stagedAppRaw = { ...baseApp, domains: origins };
    const stagedApp = parseAppDeclaration(stagedAppRaw);
    assertCondition(
      stagedApp.dshKernel !== undefined,
      'examples/public-detail/app.json must pin dshKernel (legacy host fallback is forbidden)',
    );
    const pinnedDshKernel = stagedApp.dshKernel!;

    const stagedAppPath = join(workDir, 'app.json');
    writeFileSync(stagedAppPath, `${JSON.stringify(stagedAppRaw, null, 2)}\n`, 'utf8');

    const dbPath = join(workDir, 'db.sqlite');
    // 0. Prepare and verify the pinned DSH minimal kernel base & workerd execution target
    //    (same control-plane chain as `scripts/kernel-admin.ts prepare` & `verify`).
    const preparedKernel = prepareDshKernel({
      dbPath,
      workDir,
      version: pinnedDshKernel.version,
    });
    assertCondition(
      preparedKernel.runtimeArtifactSha256 === pinnedDshKernel.runtimeArtifactSha256,
      `prepared kernel base digest ${preparedKernel.runtimeArtifactSha256} != pinned ${pinnedDshKernel.runtimeArtifactSha256}`,
    );
    const verifiedTarget = verifyExecutionTarget({
      dbPath,
      version: pinnedDshKernel.version,
      targetHost: 'cloudflare-workers',
    });
    assertCondition(
      verifiedTarget.ok && verifiedTarget.executionSha256 !== undefined,
      'cloudflare-workers DSH execution target verification failed',
    );
    const registeredTargetExecSha256 = verifiedTarget.executionSha256!;
    const targetModuleRecord = verifiedTarget.modulesVerified.find(
      (m) => m.moduleName === 'dsh-kernel-base.js',
    );
    assertCondition(
      targetModuleRecord !== undefined,
      'verified cloudflare-workers target missing dsh-kernel-base.js module record',
    );
    const independentDiskTargetBytes = readFileSync(targetModuleRecord!.artifactPath);
    const independentDiskTargetSha256 = sha256Bytes(independentDiskTargetBytes) as Digest;
    assertCondition(
      independentDiskTargetSha256 === registeredTargetExecSha256,
      `on-disk target kernel SHA-256 ${independentDiskTargetSha256} != registered ${registeredTargetExecSha256}`,
    );
    const vendorManifest = readVendorKernelManifest(pinnedDshKernel.version).manifest;
    const kernelRecord = readDshKernelBase({ dbPath, pin: pinnedDshKernel });

    const built = await buildApp({
      appJsonPath: stagedAppPath,
      workDir,
      pluginDirs: { 'pd-plugin': pluginDir },
      dshKernelBase: { pin: kernelRecord.pin, content: kernelRecord.content },
    });

    assertCondition(
      built.lock.dshKernel !== undefined &&
        built.lock.dshKernel.runtimeArtifactSha256 === pinnedDshKernel.runtimeArtifactSha256,
      'built lock.json must carry the pinned dshKernel metadata',
    );
    const kernelBaseArtifact = built.lock.artifacts.find((a) => a.role === 'dsh-kernel-base');
    const hostModuleArtifact = built.lock.artifacts.find((a) => a.role === 'host-module');
    assertCondition(
      kernelBaseArtifact !== undefined &&
        kernelBaseArtifact.digest === pinnedDshKernel.runtimeArtifactSha256,
      'built lock.artifacts missing dsh-kernel-base matching pinned runtimeArtifactSha256',
    );
    assertCondition(hostModuleArtifact !== undefined, 'built lock.artifacts missing host-module');
    const lockKernelDiskBytes = readFileSync(
      join(workDir, 'artifacts', kernelBaseArtifact!.digest.slice('sha256:'.length)),
    );
    assertCondition(
      sha256Bytes(lockKernelDiskBytes) === pinnedDshKernel.runtimeArtifactSha256,
      'workDir dsh-kernel-base artifact bytes do not hash to pinned runtimeArtifactSha256',
    );

    initHello({
      dbPath,
      workDir,
      allowedOrigins: origins,
    });

    launched = await launchDev({
      dbPath,
      workDir,
      ports,
    });

    const primaryOrigin = origins[0];
    const secondaryOrigin = origins[1];
    const canonicalOrigin = launched.canonicalOrigin;
    assertCondition(
      canonicalOrigin === primaryOrigin,
      `expected canonicalOrigin ${primaryOrigin}, got ${String(canonicalOrigin)}`,
    );

    // 1. Cold-open GET /detail on both entries first — verify zero host wake-up.
    const detailA = await probeHtmlPage(`${primaryOrigin}/detail`);
    const detailB = await probeHtmlPage(`${secondaryOrigin}/detail`);
    const statsAfterDetail = launched.gatewayStats();
    const entryDispatchesAfterDetail = launched.entries.reduce(
      (sum, e) => sum + e.stats().hostDispatches,
      0,
    );

    assertCondition(detailA.probe.status === 200, `primary /detail expected 200, got ${detailA.probe.status}`);
    assertCondition(detailB.probe.status === 200, `secondary /detail expected 200, got ${detailB.probe.status}`);
    const detailSameBytes = Buffer.compare(detailA.bytes, detailB.bytes) === 0;
    assertCondition(detailSameBytes, 'primary and secondary /detail responses must be byte-identical');

    const expectedDetailCanonical = `${primaryOrigin}/detail`;
    const detailCanonA = detailA.probe.canonicalUrl;
    const detailCanonB = detailB.probe.canonicalUrl;
    const detailSameCanonical =
      detailCanonA === expectedDetailCanonical &&
      detailCanonB === expectedDetailCanonical &&
      new URL(detailCanonA).href === expectedDetailCanonical;
    assertCondition(
      detailSameCanonical,
      `both /detail responses must emit exact canonical URL ${expectedDetailCanonical} (got A=${String(detailCanonA)}, B=${String(detailCanonB)})`,
    );

    const detailZeroHostDispatch =
      statsAfterDetail.loaderGets === 0 &&
      statsAfterDetail.loaderBinds === 0 &&
      statsAfterDetail.businessDispatches === 0 &&
      entryDispatchesAfterDetail === 0;
    assertCondition(
      detailZeroHostDispatch,
      `GET /detail must not load or dispatch host (gateway=${JSON.stringify(statsAfterDetail)}, entryDispatches=${entryDispatchesAfterDetail})`,
    );

    // 2. Cold-open GET / on both entries — verify zero host wake-up on root entry as well.
    const rootA = await probeHtmlPage(`${primaryOrigin}/`);
    const rootB = await probeHtmlPage(`${secondaryOrigin}/`);
    const expectedRootCanonical = `${primaryOrigin}/`;
    const rootOkBothEntries =
      rootA.probe.status === 200 &&
      rootB.probe.status === 200 &&
      Buffer.compare(rootA.bytes, rootB.bytes) === 0 &&
      rootA.probe.canonicalUrl === expectedRootCanonical &&
      rootB.probe.canonicalUrl === expectedRootCanonical &&
      new URL(rootA.probe.canonicalUrl).href === expectedRootCanonical;
    assertCondition(
      rootOkBothEntries,
      `GET / must return 200 with exact canonical URL ${expectedRootCanonical} on both entries (got A=${String(rootA.probe.canonicalUrl)}, B=${String(rootB.probe.canonicalUrl)})`,
    );
    const statsAfterRoot = launched.gatewayStats();
    const entryDispatchesAfterRoot = launched.entries.reduce(
      (sum, e) => sum + e.stats().hostDispatches,
      0,
    );
    const rootZeroHostDispatch =
      statsAfterRoot.loaderGets === 0 &&
      statsAfterRoot.loaderBinds === 0 &&
      statsAfterRoot.businessDispatches === 0 &&
      entryDispatchesAfterRoot === 0;
    assertCondition(
      rootZeroHostDispatch,
      `cold GET / must not load or dispatch host (gateway=${JSON.stringify(statsAfterRoot)}, entryDispatches=${entryDispatchesAfterRoot})`,
    );

    // 3. GET /sitemap.xml on both entries — must list ONLY the primary entry root.
    const sitemapResA = await fetch(`${primaryOrigin}/sitemap.xml`);
    const sitemapResB = await fetch(`${secondaryOrigin}/sitemap.xml`);
    const sitemapLocsA = extractSitemapLocs(await sitemapResA.text());
    const sitemapLocsB = extractSitemapLocs(await sitemapResB.text());
    const expectedLoc = `${primaryOrigin}/`;
    const sitemapPrimaryOnly =
      sitemapResA.status === 200 &&
      sitemapResB.status === 200 &&
      sitemapLocsA.length === 1 &&
      sitemapLocsA[0] === expectedLoc &&
      sitemapLocsB.length === 1 &&
      sitemapLocsB[0] === expectedLoc;
    assertCondition(
      sitemapPrimaryOnly,
      `sitemap.xml must list only [${expectedLoc}], got A=${JSON.stringify(sitemapLocsA)} B=${JSON.stringify(sitemapLocsB)}`,
    );

    // 4. Unknown path must return honest 404 (and still zero loader activity).
    const missingRes = await fetch(`${primaryOrigin}/nonexistent-public-route`);
    const unknownPath404 = missingRes.status === 404;
    assertCondition(unknownPath404, `unknown path expected 404, got ${missingRes.status}`);
    const statsBeforeHost = launched.gatewayStats();
    assertCondition(
      statsBeforeHost.loaderGets === 0 &&
        statsBeforeHost.loaderBinds === 0 &&
        statsBeforeHost.businessDispatches === 0,
      'light entries + sitemap + 404 must leave loaderGets/loaderBinds/businessDispatches at 0',
    );

    // 5. Optional DSH host contrast check: single POST /host/greet verified via response
    //    `dshKernel`, `KernelIdentity` module-graph validation, and independent SHA-256 digests.
    let hostContrast: DemoReport['hostContrast'] = null;
    if (opts.hostCheck) {
      resetLastLoaderDispatchSample();
      const endpoint = `${primaryOrigin}/host/greet`;
      const hostRes = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'public-detail-demo' }),
      });
      assertCondition(hostRes.status === 200, `POST /host/greet expected 200, got ${hostRes.status}`);
      const payload = (await hostRes.json()) as {
        message?: unknown;
        dshKernel?: DshKernelResponseField;
      };
      const message = typeof payload.message === 'string' ? payload.message : JSON.stringify(payload);
      const afterHost = launched.gatewayStats();
      assertCondition(
        afterHost.loaderGets === 1 &&
          afterHost.loaderBinds === 1 &&
          afterHost.businessDispatches === 1 &&
          afterHost.unregisteredRejects === 0,
        `expected exactly 1 loader get/bind/business dispatch after first POST /host/greet, got ${JSON.stringify({
          loaderGets: afterHost.loaderGets,
          loaderBinds: afterHost.loaderBinds,
          businessDispatches: afterHost.businessDispatches,
          unregisteredRejects: afterHost.unregisteredRejects,
        })}`,
      );
      assertCondition(
        launched.entries[0]!.stats().hostDispatches === 1 &&
          launched.entries[1]!.stats().hostDispatches === 0,
        'only primary entry should record 1 host dispatch',
      );

      // Verify response `dshKernel` observation field against pinned target + independent digests
      const dk = payload.dshKernel;
      assertCondition(
        dk !== undefined && dk !== null && typeof dk === 'object',
        'POST /host/greet response missing dshKernel observation object',
      );
      assertCondition(dk!.loaderActive === true, 'dshKernel.loaderActive must be true');
      assertCondition(
        dk!.upstreamTag === pinnedDshKernel.upstreamTag,
        `dshKernel.upstreamTag mismatch: ${String(dk!.upstreamTag)} != ${pinnedDshKernel.upstreamTag}`,
      );
      assertCondition(
        dk!.version === pinnedDshKernel.version,
        `dshKernel.version mismatch: ${String(dk!.version)} != ${pinnedDshKernel.version}`,
      );
      assertCondition(
        dk!.commit === pinnedDshKernel.commit,
        `dshKernel.commit mismatch: ${String(dk!.commit)} != ${pinnedDshKernel.commit}`,
      );
      assertCondition(
        dk!.pluginInterfaceVersion === pinnedDshKernel.pluginInterfaceVersion,
        `dshKernel.pluginInterfaceVersion mismatch: ${String(dk!.pluginInterfaceVersion)}`,
      );
      assertCondition(
        dk!.transformedForWorkerd === true,
        'dshKernel.transformedForWorkerd must be true',
      );
      assertCondition(
        dk!.sourceArtifactSha256 === pinnedDshKernel.runtimeArtifactSha256,
        `dshKernel.sourceArtifactSha256 mismatch: ${String(dk!.sourceArtifactSha256)} != ${pinnedDshKernel.runtimeArtifactSha256}`,
      );
      assertCondition(
        typeof dk!.executedKernelSha256 === 'string' &&
          dk!.executedKernelSha256 === dk!.runtimeArtifactSha256 &&
          dk!.executedKernelSha256 === registeredTargetExecSha256,
        `dshKernel executed SHA-256 (${String(dk!.executedKernelSha256)}) must match registered cloudflare-workers target (${registeredTargetExecSha256})`,
      );
      const sdkDigestDistinct =
        pinnedDshKernel.sdkSha256 === undefined ||
        (dk!.executedKernelSha256 !== pinnedDshKernel.sdkSha256 &&
          dk!.sourceArtifactSha256 !== pinnedDshKernel.sdkSha256);
      assertCondition(sdkDigestDistinct, 'SDK digest must never substitute for execution kernel digest');

      // Independent LOADER.get raw module sample hash verification + KernelIdentity contract check
      const sample = getLastLoaderDispatchSample();
      assertCondition(
        sample !== null && sample.isDsh === true && sample.businessHandlerInvoked === true,
        'gateway must capture a DSH LOADER.get module sample with businessHandlerInvoked=true',
      );
      const deliveredKernelSrc = sample!.modules['dsh-kernel-base.js'];
      const deliveredHostSrc = sample!.modules['host.js'];
      assertCondition(
        typeof deliveredKernelSrc === 'string' && deliveredKernelSrc.length > 0,
        'LOADER.get module sample missing dsh-kernel-base.js',
      );
      assertCondition(
        typeof deliveredHostSrc === 'string' && deliveredHostSrc.length > 0,
        'LOADER.get module sample missing host.js',
      );

      const independentLoaderKernelSha256 = sha256Bytes(
        Buffer.from(deliveredKernelSrc, 'utf8'),
      ) as Digest;
      const independentLoaderHostSha256 = sha256Bytes(
        Buffer.from(deliveredHostSrc, 'utf8'),
      ) as Digest;

      assertCondition(
        independentLoaderKernelSha256 === registeredTargetExecSha256 &&
          independentLoaderKernelSha256 === independentDiskTargetSha256 &&
          independentLoaderKernelSha256 === dk!.executedKernelSha256 &&
          independentLoaderKernelSha256 === sample!.audit.executedKernelDigest,
        `independent LOADER.get dsh-kernel-base.js SHA-256 (${independentLoaderKernelSha256}) mismatch against target (${registeredTargetExecSha256}) / http (${String(dk!.executedKernelSha256)}) / audit (${String(sample!.audit.executedKernelDigest)})`,
      );
      assertCondition(
        independentLoaderHostSha256 === hostModuleArtifact!.digest,
        `independent LOADER.get host.js SHA-256 (${independentLoaderHostSha256}) != lock host-module (${hostModuleArtifact!.digest})`,
      );

      const measuredFinalModules: KernelExecutionModule[] = sample!.audit.modules.map((m) => {
        const rawSrc = sample!.modules[m.name];
        assertCondition(
          typeof rawSrc === 'string',
          `LOADER.get sample missing declared module ${m.name}`,
        );
        const modBytes = Buffer.from(rawSrc, 'utf8');
        return {
          name: m.name,
          role: m.role as KernelModuleRole,
          sha256: sha256Bytes(modBytes) as Digest,
          byteSize: modBytes.byteLength,
        };
      });
      const independentGraphDigest = computeModuleGraphDigest(measuredFinalModules);
      assertCondition(
        independentGraphDigest === dk!.moduleGraphDigest &&
          independentGraphDigest === sample!.audit.graphDigest,
        `independent moduleGraphDigest (${independentGraphDigest}) mismatch against http (${String(dk!.moduleGraphDigest)}) / audit (${sample!.audit.graphDigest})`,
      );

      const expectedKernelIdentity: KernelIdentity = {
        contractVersion: 'kernel-v1',
        lockScope: 'composition-release',
        upstream: {
          source: 'deepseek-ai/dsh',
          tag: pinnedDshKernel.upstreamTag,
          version: pinnedDshKernel.version,
          commit: pinnedDshKernel.commit,
          distilledArtifactSha256: pinnedDshKernel.runtimeArtifactSha256,
          distilledByteSize: vendorManifest.kernelBase.byteSize,
          sourceFiles: [
            {
              path: vendorManifest.kernelBase.outputPath,
              sha256: vendorManifest.kernelBase.sha256,
              byteSize: vendorManifest.kernelBase.byteSize,
            },
          ],
        },
        executionTarget: {
          platform: 'workerd',
          kernelArtifactSha256: registeredTargetExecSha256,
          kernelByteSize: independentDiskTargetBytes.byteLength,
          moduleGraphDigest: independentGraphDigest,
          targetTransforms: Array.isArray(dk!.targetTransforms)
            ? (dk!.targetTransforms as string[])
            : [],
        },
        finalModules: measuredFinalModules,
        abi: {
          pluginInterfaceVersion: pinnedDshKernel.pluginInterfaceVersion,
          hostInterfaceVersion: built.lock.hostInterfaceVersion,
        },
        ...(pinnedDshKernel.sdkSha256 !== undefined
          ? { sdk: { digest: pinnedDshKernel.sdkSha256, role: 'metadata-only' as const } }
          : {}),
      };
      const verifiedIdentity = verifyExecutionModulesAgainstIdentity(
        sample!.modules,
        expectedKernelIdentity,
        pinnedDshKernel.sdkSha256 !== undefined
          ? { knownSdkDigests: [pinnedDshKernel.sdkSha256] }
          : undefined,
      );
      assertCondition(
        verifiedIdentity.verifiedKernelArtifactSha256 === registeredTargetExecSha256 &&
          verifiedIdentity.verifiedModuleGraphDigest === independentGraphDigest,
        'verifyExecutionModulesAgainstIdentity result mismatch',
      );
      assertCondition(
        afterHost.lastDispatchAudit !== null &&
          afterHost.lastDispatchAudit.verifiedInGateway === true &&
          afterHost.lastDispatchAudit.executedKernelDigest === registeredTargetExecSha256 &&
          afterHost.lastDispatchAudit.graphDigest === independentGraphDigest,
        'gateway lastDispatchAudit verification failed',
      );

      hostContrast = {
        endpoint,
        status: hostRes.status,
        message,
        loaderGetsAfter: afterHost.loaderGets,
        loaderBindsAfter: afterHost.loaderBinds,
        businessDispatchesAfter: afterHost.businessDispatches,
        unregisteredRejectsAfter: afterHost.unregisteredRejects,
        dshKernel: {
          upstreamTag: dk!.upstreamTag as string,
          version: dk!.version as string,
          commit: dk!.commit as string,
          pluginInterfaceVersion: dk!.pluginInterfaceVersion as number,
          loaderActive: true,
          transformedForWorkerd: true,
          sourceArtifactSha256: dk!.sourceArtifactSha256 as Digest,
          executedKernelSha256: dk!.executedKernelSha256 as Digest,
          executedKernelByteSize: Number(dk!.executedKernelByteSize),
          moduleGraphDigest: dk!.moduleGraphDigest as Digest,
          adapterGraphDigest: dk!.adapterGraphDigest as Digest,
        },
        independentAudit: {
          registeredTargetExecSha256,
          independentDiskTargetSha256,
          independentLoaderKernelSha256,
          independentLoaderHostSha256,
          lockHostModuleSha256: hostModuleArtifact!.digest,
          verifiedKernelIdentityGraphDigest: verifiedIdentity.verifiedModuleGraphDigest,
          verifiedInGateway: afterHost.lastDispatchAudit.verifiedInGateway,
          sdkDigestDistinct,
        },
      };
    }

    const report: DemoReport = {
      appId: built.lock.app.id,
      releaseId: built.releaseId,
      artifactRoles: built.lock.artifacts.map((a) => a.role),
      dshKernelPin: pinnedDshKernel,
      canonicalOrigin,
      workDir,
      workDirOwnership: {
        requestedWorkDir: preparedWorkDir.requestedWorkDir,
        ownedTempDir: preparedWorkDir.ownedTempDir,
        ownedRunSubdir: preparedWorkDir.ownedRunSubdir,
        existedBefore: preparedWorkDir.existedBefore,
        runMarkerFile: preparedWorkDir.markerPath,
        cleanupActionOnExit: determineCleanupAction(preparedWorkDir, opts, true),
      },
      entries: [
        {
          role: 'primary (canonical)',
          origin: primaryOrigin,
          root: rootA.probe,
          detail: detailA.probe,
          sitemapStatus: sitemapResA.status,
          sitemapLocs: sitemapLocsA,
        },
        {
          role: 'secondary',
          origin: secondaryOrigin,
          root: rootB.probe,
          detail: detailB.probe,
          sitemapStatus: sitemapResB.status,
          sitemapLocs: sitemapLocsB,
        },
      ],
      checks: {
        detailSameBytes,
        detailSameCanonical,
        detailZeroHostDispatch,
        rootOkBothEntries,
        rootZeroHostDispatch,
        sitemapPrimaryOnly,
        unknownPath404,
        hostContrastDispatched:
          hostContrast === null
            ? null
            : hostContrast.businessDispatchesAfter === 1 && hostContrast.loaderBindsAfter === 1,
        hostContrastDshVerified:
          hostContrast === null
            ? null
            : hostContrast.dshKernel.loaderActive &&
              hostContrast.independentAudit.verifiedInGateway &&
              hostContrast.independentAudit.sdkDigestDistinct,
      },
      hostContrast,
    };

    runSucceeded = true;

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      renderHumanReport(report);
    }

    if (opts.serve) {
      shouldKeepServing = true;
      if (!opts.json) {
        console.log('\nServers running (press Ctrl-C to stop):');
        console.log(`  Primary root:     ${primaryOrigin}/`);
        console.log(`  Primary detail:   ${primaryOrigin}/detail`);
        console.log(`  Secondary root:   ${secondaryOrigin}/`);
        console.log(`  Secondary detail: ${secondaryOrigin}/detail`);
      }
      let closing = false;
      const shutdown = (): void => {
        if (closing) return;
        closing = true;
        void launched?.close().then(
          () => process.exit(0),
          () => process.exit(1),
        );
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      await new Promise<never>(() => {});
    }
  } finally {
    if (!shouldKeepServing && launched !== undefined) {
      await launched.close();
    }
    cleanupWorkDir(preparedWorkDir, opts, shouldKeepServing, runSucceeded);
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`public-detail demo failed: ${message}`);
  process.exit(1);
});
