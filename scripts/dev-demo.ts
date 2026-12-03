// Ephemeral-secret loopback demo launcher: serves registered entries with a per-process random
// signing secret and an explicit demo session user for `POST /_aiapp/demo-session`.
// Usage: tsx scripts/dev-demo.ts <db.sqlite> <workDir> [--ports <p1,p2,...>] [--user <id>] [--bootstrap-dual]
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp, buildPackageExport } from '../src/build/index.js';
import { initHello } from '../src/control/index.js';
import { publishExport, readPublishedExport } from '../src/control/exports-admin.js';
import { prepareDshKernel, readDshKernelBase, SUPPORTED_DSH_KERNELS } from '../src/control/kernel-admin.js';
import { formatLaunchSummary, launchDev } from '../src/launcher/index.js';

function parsePortValue(raw: string, flagName: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${flagName} expects an integer in 1..65535`);
  }
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${flagName} expects an integer in 1..65535`);
  }
  return port;
}

function parsePorts(raw: string | undefined): number[] | undefined {
  if (raw === undefined) return undefined;
  const parts = raw.split(',').map((p) => p.trim());
  if (parts.length === 0 || parts.some((p) => p.length === 0)) {
    throw new Error('--ports expects comma-separated port numbers in 1..65535');
  }
  return parts.map((p) => parsePortValue(p, '--ports'));
}

function parseArgs(argv: string[]): {
  positionals: string[];
  ports?: number[];
  user: string;
  bootstrapDual: boolean;
} {
  const positionals: string[] = [];
  let ports: number[] | undefined;
  let user = 'demo-user';
  let bootstrapDual = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--port') {
      const value = argv[++i];
      if (value === undefined) {
        throw new Error('--port expects an integer in 1..65535');
      }
      ports = [parsePortValue(value.trim(), '--port')];
    } else if (arg === '--ports') {
      ports = parsePorts(argv[++i]);
    } else if (arg === '--user') {
      const value = argv[++i];
      if (value === undefined || value.trim().length === 0) {
        throw new Error('--user expects a non-empty user id');
      }
      user = value.trim();
    } else if (arg === '--bootstrap-dual') {
      bootstrapDual = true;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, ports, user, bootstrapDual };
}

function assertLoopbackOrigins(entries: ReadonlyArray<{ origin: string }>): void {
  for (const entry of entries) {
    const parsed = new URL(entry.origin);
    if (parsed.hostname !== '127.0.0.1') {
      throw new Error(`dev-demo refuses non-loopback origin: ${entry.origin}`);
    }
  }
}

async function bootstrapDualDemo(dbPath: string, workDir: string): Promise<void> {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });

  const stagingRoot = mkdtempSync(join(dirname(resolve(dbPath)), 'demo-bootstrap-'));
  try {
    const providerSrcCopy = join(stagingRoot, 'provider-pkg-b1');
    cpSync(join(repoRoot, 'examples/cross-app/hello-provider/pkg-b1'), providerSrcCopy, {
      recursive: true,
    });
    for (const exportName of ['ui-dual', 'ui-dual-alt', 'dsh-host']) {
      const built = await buildPackageExport({ pluginDir: providerSrcCopy, exportName });
      await publishExport({ dbPath, workDir, item: built });
    }

    const helloWork = join(stagingRoot, 'hello-work');
    await buildApp({
      appJsonPath: join(repoRoot, 'examples/cross-app/hello-provider/app-b1.json'),
      pluginDirs: { 'hello-provider-pkg': providerSrcCopy },
      workDir: helloWork,
    });
    cpSync(join(helloWork, 'artifacts'), join(workDir, 'artifacts'), { recursive: true });
    initHello({ dbPath, workDir: helloWork, allowedOrigins: ['http://127.0.0.1:8787'] });

    // Physically delete provider source copy before building consumer.
    rmSync(providerSrcCopy, { recursive: true, force: true });

    const publishedExports = [
      await readPublishedExport({
        dbPath,
        workDir,
        packageId: 'hello-provider-pkg',
        version: '1.0.0',
        exportName: 'ui-dual',
      }),
      await readPublishedExport({
        dbPath,
        workDir,
        packageId: 'hello-provider-pkg',
        version: '1.0.0',
        exportName: 'dsh-host',
      }),
    ];
    const kernelEntry = SUPPORTED_DSH_KERNELS[0]!;
    const dshKernelBase = readDshKernelBase({
      dbPath,
      pin: {
        upstreamTag: kernelEntry.upstreamTag,
        version: kernelEntry.version,
        commit: kernelEntry.commit,
        pluginInterfaceVersion: kernelEntry.pluginInterfaceVersion,
        runtimeArtifactSha256: kernelEntry.runtimeArtifactSha256,
        sdkSha256: kernelEntry.sdkSha256,
      },
    });
    const peerWork = join(stagingRoot, 'peer-work');
    await buildApp({
      appJsonPath: join(repoRoot, 'examples/cross-app/hello-peer/dual.app.json'),
      pluginDirs: {
        'hello-peer-dual-client': join(repoRoot, 'examples/cross-app/hello-peer/dual-client'),
      },
      publishedExports,
      dshKernelBase,
      workDir: peerWork,
    });
    cpSync(join(peerWork, 'artifacts'), join(workDir, 'artifacts'), { recursive: true });
    initHello({ dbPath, workDir: peerWork, allowedOrigins: ['http://127.0.0.1:8789'] });
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const { positionals, ports, user, bootstrapDual } = parseArgs(process.argv.slice(2));
  const [dbPath, workDir] = positionals;
  if (!dbPath || !workDir) {
    console.error(
      'usage: tsx scripts/dev-demo.ts <db.sqlite> <workDir> [--ports <p1,p2,...>] [--user <id>] [--bootstrap-dual]',
    );
    process.exit(2);
  }

  if (bootstrapDual) {
    await bootstrapDualDemo(dbPath, workDir);
  }

  const ephemeralSecret = randomBytes(32).toString('hex');
  const launched = await launchDev({
    dbPath,
    workDir,
    ports,
    syntheticAuthSecret: ephemeralSecret,
    demoSessionUser: { id: user, scopes: ['greet'] },
  });

  try {
    assertLoopbackOrigins(launched.entries);
  } catch (err) {
    await launched.close();
    throw err;
  }

  // formatLaunchSummary already emits the AIAPP_DEV_URL machine line exactly once.
  console.log(formatLaunchSummary(launched, { header: `aiapp-core dev-demo server (loopback 127.0.0.1 only, user=${user})` }));

  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    void launched.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await new Promise<never>(() => {}); // run until signaled
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`dev-demo failed: ${message}`);
  process.exit(1);
});
