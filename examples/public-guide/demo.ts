// Empty-temp-dir end-to-end verification demo for `examples/public-guide`.
//
// Follows private per-run subdirectory / non-overwrite discipline:
// - Auto-creates an isolated temp dir under os.tmpdir() when --work-dir is omitted.
// - When --work-dir is provided, stages all outputs inside a private per-run subdirectory
//   so pre-existing files are never overwritten or deleted.
// - Checks that built lock & artifact files actually exist on disk before claiming success.
// - Allocates two ephemeral free loopback ports (listen on port 0, close immediately)
//   and always closes launched dev servers on exit.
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
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../../src/build/index.js';
import { initHello } from '../../src/control/index.js';
import { launchDev } from '../../src/launcher/index.js';
import {
  getLastLoaderDispatchSample,
  resetLastLoaderDispatchSample,
} from '../../src/runtime/execute.js';

const TEMP_DIR_PREFIX = 'aiapp-public-guide-';
const PRIVATE_RUN_SUBDIR_PREFIX = '.aiapp-public-guide-run-';
const RUN_MARKER_FILENAME = '.aiapp-public-guide-run-marker.json';
const RUN_MARKER_OWNER = 'examples/public-guide/demo.ts';

const TITLE_RE = /<title>([^<]+)<\/title>/i;
const H1_RE = /<h1[^>]*>([^<]+)<\/h1>/i;
const SCRIPT_TAG_RE = /<script\b/i;
const INLINE_HANDLER_RE = /\son[a-z]+\s*=/i;
const EXTERNAL_URL_RE = /\bhttps?:\/\//i;

interface CliOptions {
  workDir?: string;
  allowExisting: boolean;
  ports?: [number, number];
  json: boolean;
  keep: boolean;
}

interface PreparedWorkDir {
  workDir: string;
  ownedTempDir: boolean;
  ownedRunSubdir: boolean;
  markerPath: string;
}

interface PageResult {
  path: string;
  primaryStatus: number;
  secondaryStatus: number;
  byteIdentical: boolean;
  sha256: string;
  title: string;
  h1: string;
  bytes: number;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    allowExisting: false,
    json: false,
    keep: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--work-dir') {
      const value = argv[++i];
      if (!value) throw new Error('--work-dir expects a directory path');
      opts.workDir = resolve(value);
    } else if (arg === '--allow-existing') {
      opts.allowExisting = true;
    } else if (arg === '--ports') {
      const value = argv[++i];
      if (!value) throw new Error('--ports expects <p1,p2>');
      const parts = value.split(',').map((p) => Number(p.trim()));
      if (
        parts.length !== 2 ||
        parts.some((p) => !Number.isInteger(p) || p <= 0 || p > 65535) ||
        parts[0] === parts[1]
      ) {
        throw new Error('--ports expects two distinct valid port numbers');
      }
      opts.ports = [parts[0]!, parts[1]!];
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--keep') {
      opts.keep = true;
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return opts;
}

function prepareWorkDir(opts: CliOptions): PreparedWorkDir {
  const runId = randomBytes(6).toString('hex');
  if (!opts.workDir) {
    const workDir = mkdtempSync(join(tmpdir(), TEMP_DIR_PREFIX));
    const markerPath = join(workDir, RUN_MARKER_FILENAME);
    writeFileSync(
      markerPath,
      JSON.stringify({ owner: RUN_MARKER_OWNER, runId, workDir, createdAt: new Date().toISOString() }, null, 2),
      'utf8',
    );
    return { workDir, ownedTempDir: true, ownedRunSubdir: true, markerPath };
  }

  const parent = opts.workDir;
  if (existsSync(parent)) {
    if (!statSync(parent).isDirectory()) {
      throw new Error(`--work-dir is not a directory: ${parent}`);
    }
    const entries = readdirSync(parent);
    if (entries.length > 0 && !opts.allowExisting) {
      throw new Error(`--work-dir is not empty (pass --allow-existing to stage in a private subdir): ${parent}`);
    }
  } else {
    mkdirSync(parent, { recursive: true });
  }

  const workDir = join(parent, `${PRIVATE_RUN_SUBDIR_PREFIX}${runId}`);
  mkdirSync(workDir, { recursive: false });
  const markerPath = join(workDir, RUN_MARKER_FILENAME);
  writeFileSync(
    markerPath,
    JSON.stringify({ owner: RUN_MARKER_OWNER, runId, workDir, createdAt: new Date().toISOString() }, null, 2),
    'utf8',
  );
  return { workDir, ownedTempDir: false, ownedRunSubdir: true, markerPath };
}

function cleanupWorkDir(prepared: PreparedWorkDir): void {
  if (!prepared.ownedRunSubdir || !existsSync(prepared.markerPath)) return;
  rmSync(prepared.workDir, { recursive: true, force: true });
}

async function allocateFreePort(): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    const server = net.createServer();
    server.unref();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => rejectPort(new Error('failed to allocate ephemeral port')));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) rejectPort(err);
        else resolvePort(port);
      });
    });
  });
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function assertStaticReadableHtml(path: string, html: string): { title: string; h1: string } {
  if (SCRIPT_TAG_RE.test(html)) {
    throw new Error(`${path}: unexpected <script> tag in static public page`);
  }
  if (INLINE_HANDLER_RE.test(html)) {
    throw new Error(`${path}: unexpected inline event handler in static public page`);
  }
  if (EXTERNAL_URL_RE.test(html)) {
    throw new Error(`${path}: unexpected external http(s) URL in static public page`);
  }
  const title = TITLE_RE.exec(html)?.[1]?.trim() ?? '';
  const h1 = H1_RE.exec(html)?.[1]?.trim() ?? '';
  if (!title || !h1) {
    throw new Error(`${path}: missing readable <title> or <h1> in static public page`);
  }
  return { title, h1 };
}

function verifyBuiltArtifactsOnDisk(workDir: string): { lockPath: string; artifactCount: number } {
  const lockPath = join(workDir, 'lock.json');
  if (!existsSync(lockPath)) {
    throw new Error(`missing build artifact: ${lockPath}`);
  }
  // Lock artifacts are content-addressed by digest (no per-record path field);
  // resolve each artifact to workDir/artifacts/<hex> and verify presence + size.
  const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as {
    artifacts?: Array<{ role?: string; digest?: string; byteSize?: number }>;
  };
  const artifacts = lock.artifacts ?? [];
  if (artifacts.length === 0) {
    throw new Error(`lock.json contains no built artifacts: ${lockPath}`);
  }
  for (const record of artifacts) {
    if (!record.digest || !/^sha256:[0-9a-f]{64}$/.test(record.digest)) {
      throw new Error(`artifact record missing valid digest in ${lockPath}`);
    }
    const artifactAbs = join(workDir, 'artifacts', record.digest.replace(/^sha256:/, ''));
    if (!existsSync(artifactAbs) || statSync(artifactAbs).size === 0) {
      throw new Error(`built artifact missing or empty on disk: ${artifactAbs}`);
    }
  }
  return { lockPath, artifactCount: artifacts.length };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const exampleDir = dirname(fileURLToPath(import.meta.url));
  const sourceAppPath = join(exampleDir, 'app.json');
  const pluginDir = join(exampleDir, 'plugin');

  const prepared = prepareWorkDir(opts);
  let succeeded = false;

  try {
    const port1 = opts.ports ? opts.ports[0] : await allocateFreePort();
    let port2 = opts.ports ? opts.ports[1] : await allocateFreePort();
    while (port2 === port1) {
      port2 = await allocateFreePort();
    }
    const origins = [`http://127.0.0.1:${port1}`, `http://127.0.0.1:${port2}`];

    const stagedApp = JSON.parse(readFileSync(sourceAppPath, 'utf8')) as Record<string, unknown>;
    stagedApp['domains'] = origins;
    const stagedAppPath = join(prepared.workDir, 'app.json');
    writeFileSync(stagedAppPath, JSON.stringify(stagedApp, null, 2) + '\n', 'utf8');

    const buildResult = await buildApp({
      appJsonPath: stagedAppPath,
      workDir: prepared.workDir,
      pluginDirs: { 'public-guide-plugin': pluginDir },
    });

    const verifiedArtifacts = verifyBuiltArtifactsOnDisk(prepared.workDir);

    const dbPath = join(prepared.workDir, 'db.sqlite');
    const initResult = initHello({
      dbPath,
      workDir: prepared.workDir,
      allowedOrigins: origins,
    });

    resetLastLoaderDispatchSample();
    const launched = await launchDev({
      dbPath,
      workDir: prepared.workDir,
      ports: [port1, port2],
    });

    try {
      const paths = ['/', '/guide/start', '/guide/faq'] as const;
      const results = new Map<string, PageResult>();
      const bodies = new Map<string, string>();

      for (const pagePath of paths) {
        const res1 = await fetch(`${origins[0]}${pagePath}`);
        const body1 = await res1.text();
        const res2 = await fetch(`${origins[1]}${pagePath}`);
        const body2 = await res2.text();

        if (res1.status !== 200 || res2.status !== 200) {
          throw new Error(
            `${pagePath}: expected HTTP 200 on both entries, got ${res1.status} and ${res2.status}`,
          );
        }
        if (body1 !== body2) {
          throw new Error(`${pagePath}: response bodies differ between ${origins[0]} and ${origins[1]}`);
        }
        const { title, h1 } = assertStaticReadableHtml(pagePath, body1);
        results.set(pagePath, {
          path: pagePath,
          primaryStatus: res1.status,
          secondaryStatus: res2.status,
          byteIdentical: body1 === body2,
          sha256: sha256Hex(body1),
          title,
          h1,
          bytes: Buffer.byteLength(body1, 'utf8'),
        });
        bodies.set(pagePath, body1);
      }

      const startBody = bodies.get('/guide/start')!;
      const faqBody = bodies.get('/guide/faq')!;
      if (startBody === faqBody) {
        throw new Error('/guide/start and /guide/faq returned identical bodies; expected distinct pages');
      }

      const hostDispatch = getLastLoaderDispatchSample();
      if (hostDispatch !== null) {
        throw new Error(`expected zero host dispatches, observed: ${JSON.stringify(hostDispatch)}`);
      }

      succeeded = true;
      const summary = {
        ok: true,
        releaseId: initResult.releaseId,
        lockPath: verifiedArtifacts.lockPath,
        artifactCount: verifiedArtifacts.artifactCount,
        origins,
        zeroHostVerified: true,
        distinctPublicPagesVerified: true,
        pages: Array.from(results.values()),
        buildReleaseId: buildResult.releaseId,
      };

      if (opts.json) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        console.log(`public-guide demo ok (releaseId=${initResult.releaseId}, artifacts=${verifiedArtifacts.artifactCount})`);
        for (const page of summary.pages) {
          console.log(`  ${page.path} -> 200/200 (${page.bytes} bytes, title="${page.title}")`);
        }
        console.log(`  zeroHostVerified=true distinctPublicPagesVerified=true`);
      }
    } finally {
      await launched.close();
    }
  } finally {
    if (!opts.keep && (succeeded || prepared.ownedTempDir)) {
      cleanupWorkDir(prepared);
    }
  }
}

main().catch((err: unknown) => {
  console.error(`public-guide demo failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
