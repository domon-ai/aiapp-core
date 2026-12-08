// Export admin CLI: publish immutable plugin exports, revoke a single published export,
// or revoke a provider's managed service export.
// Usage:
//   tsx scripts/export-admin.ts <db.sqlite> <workDir> publish <pluginDir> --export <name> [--export <name> ...] [--provider-app <appId>]
//   tsx scripts/export-admin.ts <db.sqlite> <workDir> revoke-export <packageId> <version> <exportName>
//   tsx scripts/export-admin.ts <db.sqlite> <workDir> revoke-service <appId> <exportName> [--env local] [--interface-version 1]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildPackageExport } from '../src/build/index.js';
import { parsePluginManifest } from '../src/contracts/index.js';
import type { PublishedExportInput } from '../src/contracts/index.js';
import {
  publishExport,
  readPublishedExport,
  revokeAppService,
  revokePublishedExport,
} from '../src/control/index.js';
import { parseSafeJson } from './safe-json.mjs';

function usage(): never {
  console.error(
    'usage: tsx scripts/export-admin.ts <db.sqlite> <workDir> publish <pluginDir> --export <name> [--export <name> ...] [--provider-app <appId>]\n' +
      '       tsx scripts/export-admin.ts <db.sqlite> <workDir> revoke-export <packageId> <version> <exportName>\n' +
      '       tsx scripts/export-admin.ts <db.sqlite> <workDir> revoke-service <appId> <exportName> [--env local] [--interface-version 1]',
  );
  process.exit(2);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const [dbPath, workDir, command, ...rest] = argv;
  if (!dbPath || !workDir || !command) usage();

  if (command === 'publish') {
    let pluginDir: string | undefined;
    const exportNames: string[] = [];
    let providerAppId: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg === '--export') {
        const name = rest[++i];
        if (!name) usage();
        exportNames.push(name);
      } else if (arg === '--provider-app') {
        providerAppId = rest[++i];
        if (!providerAppId) usage();
      } else if (!arg.startsWith('--') && pluginDir === undefined) {
        pluginDir = arg;
      } else {
        usage();
      }
    }
    if (!pluginDir || exportNames.length === 0) usage();
    const manifest = parsePluginManifest(parseSafeJson(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')));
    for (const exportName of exportNames) {
      const decl = manifest.exports[exportName];
      const publishedDeps: PublishedExportInput[] = [];
      if (decl?.dependencies) {
        for (const dep of decl.dependencies) {
          publishedDeps.push(
            readPublishedExport({
              dbPath,
              workDir,
              packageId: dep.packageId,
              version: dep.version,
              exportName: dep.exportName,
            }),
          );
        }
      }
      const item = await buildPackageExport({ pluginDir, exportName, publishedDeps });
      const res = publishExport({ dbPath, workDir, item, providerAppId });
      console.log(`publish ok`);
      console.log(`  package:  ${item.packageId}@${item.version}#${item.exportName} (${item.exportKind})`);
      console.log(`  digest:   ${res.artifactDigest}`);
      console.log(`  created:  ${res.created}`);
    }
    return;
  }

  if (command === 'revoke-export') {
    const [packageId, version, exportName] = rest;
    if (!packageId || !version || !exportName || rest.length !== 3) usage();
    const res = revokePublishedExport({ dbPath, packageId, version, exportName });
    console.log(`revoke-export ok`);
    console.log(`  export:   ${packageId}@${version}#${exportName}`);
    console.log(`  revoked:  ${res.revoked}`);
    return;
  }

  if (command === 'revoke-service') {
    let appId: string | undefined;
    let exportName: string | undefined;
    let environment = 'local';
    let interfaceVersion = 1;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg === '--env') environment = rest[++i] ?? usage();
      else if (arg === '--interface-version') {
        const v = rest[++i];
        if (!v || !/^\d+$/.test(v)) usage();
        interfaceVersion = Number(v);
      } else if (!arg.startsWith('--') && appId === undefined) appId = arg;
      else if (!arg.startsWith('--') && exportName === undefined) exportName = arg;
      else usage();
    }
    if (!appId || !exportName) usage();
    const res = revokeAppService({ dbPath, appId, environment, exportName, interfaceVersion });
    console.log(`revoke-service ok`);
    console.log(`  service:  ${appId} (${environment}) ${exportName}@v${interfaceVersion}`);
    console.log(`  revoked:  ${res.revoked}`);
    return;
  }

  usage();
}

main().catch((err: unknown) => {
  console.error(`export-admin failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
