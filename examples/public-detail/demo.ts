// Standalone, zero-account, zero-deployment dual-entry demo for `examples/public-detail`.
//
// Runs end-to-end from an empty temp directory:
//   empty workDir -> buildApp (no dshKernel lock needed) -> initHello (dual origins) ->
//   launchDev -> verify GET /detail (byte-identical across both entries, same canonical,
//   zero host loads/dispatches) -> verify GET / (200, canonical) -> verify GET /sitemap.xml
//   (primary entry only) -> verify unknown path 404 -> optional POST /host/greet contrast.
//
// Usage:
//   tsx examples/public-detail/demo.ts [options]
//
// Options:
//   --work-dir <dir>     Empty working directory (default: fresh temp dir)
//   --allow-existing     Allow reusing a non-empty --work-dir
//   --ports <p1,p2>      Two explicit loopback ports (default: two ephemeral free ports)
//   --serve              Keep both entry servers running after verification (Ctrl-C to stop)
//   --no-host-check      Skip optional POST /host/greet contrast dispatch
//   --print-commands     Print equivalent step-by-step shell commands
//   --json               Print structured JSON summary
//   --keep               Keep auto-created temp workDir on exit
//   --cleanup            Remove workDir on exit (ignored with --serve)
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../../src/build/index.js';
import { initHello } from '../../src/control/index.js';
import { launchDev } from '../../src/launcher/index.js';

const LINK_CANONICAL_RE = /<([^>]+)>\s*;\s*rel="canonical"/i;
const LOC_TAG_RE = /<loc>([^<]+)<\/loc>/g;
const TITLE_TAG_RE = /<title>([^<]+)<\/title>/i;
const H1_TAG_RE = /<h1[^>]*>([^<]+)<\/h1>/i;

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

interface DemoReport {
  appId: string;
  releaseId: string;
  artifactRoles: string[];
  canonicalOrigin: string | null;
  workDir: string;
  entries: EntryReport[];
  checks: {
    detailSameBytes: boolean;
    detailSameCanonical: boolean;
    detailZeroHostDispatch: boolean;
    rootOkBothEntries: boolean;
    sitemapPrimaryOnly: boolean;
    unknownPath404: boolean;
    hostContrastDispatched: boolean | null;
  };
  hostContrast: {
    endpoint: string;
    status: number;
    message: string;
    businessDispatchesAfter: number;
  } | null;
}

function usage(): never {
  console.error(
    'usage: tsx examples/public-detail/demo.ts [options]\n' +
      '  --work-dir <dir>     Empty working directory (default: fresh temp dir)\n' +
      '  --allow-existing     Allow reusing a non-empty --work-dir\n' +
      '  --ports <p1,p2>      Two explicit loopback ports (default: two free ports)\n' +
      '  --serve              Keep both servers running after verification\n' +
      '  --no-host-check      Skip optional POST /host/greet contrast dispatch\n' +
      '  --print-commands     Print equivalent step-by-step shell commands\n' +
      '  --json               Print structured JSON summary\n' +
      '  --keep               Keep auto-created temp workDir on exit\n' +
      '  --cleanup            Remove workDir on exit (ignored with --serve)',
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

function prepareWorkDir(workDirOpt: string | undefined, allowExisting: boolean): {
  workDir: string;
  ephemeral: boolean;
} {
  if (workDirOpt === undefined) {
    return {
      workDir: mkdtempSync(join(tmpdir(), 'aiapp-public-detail-')),
      ephemeral: true,
    };
  }
  if (existsSync(workDirOpt)) {
    const entries = readdirSync(workDirOpt);
    if (entries.length > 0 && !allowExisting) {
      throw new Error(
        `workDir ${workDirOpt} is not empty (${entries.length} entries); pass an empty directory or --allow-existing`,
      );
    }
  } else {
    mkdirSync(workDirOpt, { recursive: true });
  }
  return { workDir: workDirOpt, ephemeral: false };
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

function assertCondition(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`verification failed: ${message}`);
  }
}

function printStepCommands(): void {
  console.log('# Equivalent copy-pasteable commands (default ports 8787,8788):');
  console.log(
    'pnpm exec tsx scripts/build.ts examples/public-detail/app.json .local/public-detail --plugin pd-plugin=examples/public-detail/plugin',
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
  console.log(`  canonicalOrigin: ${report.canonicalOrigin ?? '(none)'}`);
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
  console.log(`  /sitemap.xml lists primary entry only:      ${report.checks.sitemapPrimaryOnly}`);
  console.log(`  unknown path returns 404:                   ${report.checks.unknownPath404}`);
  if (report.hostContrast !== null) {
    console.log(
      `  host contrast (${report.hostContrast.endpoint}): ${report.hostContrast.status} "${report.hostContrast.message}" (businessDispatches=${report.hostContrast.businessDispatchesAfter})`,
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

  const { workDir, ephemeral } = prepareWorkDir(opts.workDir, opts.allowExisting);
  const ports = opts.ports ?? (await pickTwoDistinctFreePorts());
  const origins: [string, string] = [
    `http://127.0.0.1:${ports[0]}`,
    `http://127.0.0.1:${ports[1]}`,
  ];

  // Stage a copy of examples/public-detail/app.json bound to the selected loopback ports
  // so the checked-in template remains untouched while buildApp/initHello run against real origins.
  const baseApp = JSON.parse(readFileSync(sourceAppJsonPath, 'utf8')) as Record<string, unknown>;
  const stagedAppPath = join(workDir, 'app.json');
  writeFileSync(
    stagedAppPath,
    `${JSON.stringify({ ...baseApp, domains: origins }, null, 2)}\n`,
    'utf8',
  );

  const dbPath = join(workDir, 'db.sqlite');
  let launched: Awaited<ReturnType<typeof launchDev>> | undefined;
  let shouldKeepServing = false;

  try {
    const built = await buildApp({
      appJsonPath: stagedAppPath,
      workDir,
      pluginDirs: { 'pd-plugin': pluginDir },
    });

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

    const detailCanonA = detailA.probe.canonicalUrl;
    const detailCanonB = detailB.probe.canonicalUrl;
    const detailSameCanonical =
      detailCanonA !== null &&
      detailCanonA === detailCanonB &&
      new URL(detailCanonA).origin === primaryOrigin;
    assertCondition(
      detailSameCanonical,
      `both /detail responses must share canonical origin ${primaryOrigin} (got A=${String(detailCanonA)}, B=${String(detailCanonB)})`,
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

    // 2. Cold-open GET / on both entries.
    const rootA = await probeHtmlPage(`${primaryOrigin}/`);
    const rootB = await probeHtmlPage(`${secondaryOrigin}/`);
    const rootOkBothEntries =
      rootA.probe.status === 200 &&
      rootB.probe.status === 200 &&
      Buffer.compare(rootA.bytes, rootB.bytes) === 0 &&
      rootA.probe.canonicalUrl !== null &&
      rootA.probe.canonicalUrl === rootB.probe.canonicalUrl &&
      new URL(rootA.probe.canonicalUrl).origin === primaryOrigin;
    assertCondition(rootOkBothEntries, 'GET / must return 200 with matching canonical on both entries');
    assertCondition(
      launched.gatewayStats().businessDispatches === 0,
      'cold GET / must not dispatch host',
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

    // 4. Unknown path must return honest 404.
    const missingRes = await fetch(`${primaryOrigin}/nonexistent-public-route`);
    const unknownPath404 = missingRes.status === 404;
    assertCondition(unknownPath404, `unknown path expected 404, got ${missingRes.status}`);

    // 5. Optional host contrast check: POST /host/greet dispatches cleanly on demand.
    let hostContrast: DemoReport['hostContrast'] = null;
    if (opts.hostCheck) {
      const endpoint = `${primaryOrigin}/host/greet`;
      const hostRes = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'public-detail-demo' }),
      });
      assertCondition(hostRes.status === 200, `POST /host/greet expected 200, got ${hostRes.status}`);
      const payload = (await hostRes.json()) as { message?: unknown };
      const message = typeof payload.message === 'string' ? payload.message : JSON.stringify(payload);
      const afterHost = launched.gatewayStats();
      assertCondition(
        afterHost.businessDispatches >= 1,
        `expected businessDispatches >= 1 after POST /host/greet, got ${afterHost.businessDispatches}`,
      );
      hostContrast = {
        endpoint,
        status: hostRes.status,
        message,
        businessDispatchesAfter: afterHost.businessDispatches,
      };
    }

    const report: DemoReport = {
      appId: built.lock.app.id,
      releaseId: built.releaseId,
      artifactRoles: built.lock.artifacts.map((a) => a.role),
      canonicalOrigin,
      workDir,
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
        sitemapPrimaryOnly,
        unknownPath404,
        hostContrastDispatched: hostContrast === null ? null : hostContrast.businessDispatchesAfter >= 1,
      },
      hostContrast,
    };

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
    const shouldRemove = !shouldKeepServing && (opts.cleanup || (ephemeral && !opts.keep));
    if (shouldRemove) {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`public-detail demo failed: ${message}`);
  process.exit(1);
});
