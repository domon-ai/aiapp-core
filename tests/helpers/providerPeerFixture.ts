// Shared cross-app fixture for P16 dispatch-face tests: builds the hello
// provider (published ui + host exports) and hello-peer (declared
// `/service/greet` alias) into one catalog and serves the peer origin, the
// same real fixture shape the scenario9 acceptance suite drives.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';

import { buildApp, buildPackageExport } from '../../src/build/index.js';
import { initHello, prepareDshKernel } from '../../src/control/index.js';
import { publishExport, readPublishedExport } from '../../src/control/exports-admin.js';
import { startDevServer } from '../../src/runtime/server.js';
import type { DevServer } from '../../src/runtime/entry.js';
import type { SyntheticUser } from '../../src/runtime/identity.js';
import { crossAppDir } from './modules.js';
import type { Scenario } from './makeScenario.js';

export function writeAppJsonWithDomains(srcPath: string, dstPath: string, origins: string[]): void {
  const parsed = JSON.parse(readFileSync(srcPath, 'utf8')) as Record<string, unknown>;
  writeFileSync(dstPath, `${JSON.stringify({ ...parsed, domains: [...origins] }, null, 2)}\n`, 'utf8');
}

export interface ProviderPeerSetup {
  readonly providerReleaseId: string;
  readonly peerReleaseId: string;
  /** Dev server bound to the PEER origin (scenario.ports[1]); serves `/service/greet`. */
  readonly peerServer: DevServer;
}

export async function startProviderPeerServer(
  scenario: Scenario,
  verifySession?: (req: IncomingMessage) => SyntheticUser | null | Promise<SyntheticUser | null>,
): Promise<ProviderPeerSetup> {
  const providerOrigin = scenario.origins[0]!;
  const peerOrigin = scenario.origins[1]!;

  const pkgB1Dir = crossAppDir('hello-provider', 'pkg-b1');
  const uiPub = await buildPackageExport({ pluginDir: pkgB1Dir, exportName: 'ui' });
  const hostPub = await buildPackageExport({ pluginDir: pkgB1Dir, exportName: 'host' });
  await publishExport({ dbPath: scenario.dbPath, workDir: scenario.workDir, item: uiPub, providerAppId: 'hello' });
  await publishExport({ dbPath: scenario.dbPath, workDir: scenario.workDir, item: hostPub, providerAppId: 'hello' });

  const b1AppPath = join(scenario.root, 'provider-b1.app.json');
  writeAppJsonWithDomains(crossAppDir('hello-provider', 'app-b1.json'), b1AppPath, [providerOrigin]);
  const b1 = await buildApp({
    appJsonPath: b1AppPath,
    workDir: scenario.workDir,
    pluginDirs: { 'hello-provider-pkg': pkgB1Dir },
  });
  prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
  initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: [providerOrigin] });

  const readUi = await readPublishedExport({
    dbPath: scenario.dbPath,
    workDir: scenario.workDir,
    packageId: 'hello-provider-pkg',
    version: '1.0.0',
    exportName: 'ui',
  });
  const peerAppPath = join(scenario.root, 'peer.app.json');
  writeAppJsonWithDomains(crossAppDir('hello-peer', 'app.json'), peerAppPath, [peerOrigin]);
  const peer = await buildApp({
    appJsonPath: peerAppPath,
    workDir: scenario.workDir,
    pluginDirs: { 'hello-peer-client': crossAppDir('hello-peer', 'plugin') },
    publishedExports: [readUi],
  });
  initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: [peerOrigin] });

  const peerServer = await startDevServer({
    dbPath: scenario.dbPath,
    workDir: scenario.workDir,
    port: scenario.ports[1]!,
    ...(verifySession !== undefined ? { verifySession } : {}),
  });
  return { providerReleaseId: b1.releaseId, peerReleaseId: peer.releaseId, peerServer };
}
