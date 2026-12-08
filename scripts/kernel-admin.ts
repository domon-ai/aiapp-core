// Kernel admin CLI: prepare, list, status, verify, and register verified DSH
// minimal kernel bases and execution targets.
//
// Usage:
//   tsx scripts/kernel-admin.ts <db.sqlite> <workDir> prepare [--version 0.2.2-rc.4] [--source <path>]
//   tsx scripts/kernel-admin.ts <db.sqlite> list
//   tsx scripts/kernel-admin.ts <db.sqlite> status [--version <ver>] [--target <host>]
//   tsx scripts/kernel-admin.ts <db.sqlite> verify [--version <ver>] [--target <host>] [--target-id <id>]
//   tsx scripts/kernel-admin.ts --vendor-only verify [--version <ver>] [--vendor-dir <dir>]
//   tsx scripts/kernel-admin.ts <db.sqlite> <workDir> register [--version <ver>] [--target <host>]
//       [--modules-file <json>] [--transform-id <id>] [--params <json>] [--no-activate] [--expected-generation <n>]
import { readFileSync } from 'node:fs';
import {
  getKernelStatus,
  listDshKernelBases,
  prepareDshKernel,
  registerExecutionTarget,
  verifyExecutionTarget,
} from '../src/control/index.js';
import type { ExecutionModuleInput } from '../src/control/index.js';
import { parseSafeJson } from './safe-json.mjs';

function usage(): never {
  console.error(
    'usage:\n' +
      '  tsx scripts/kernel-admin.ts <db.sqlite> <workDir> prepare [--version 0.2.2-rc.4] [--source <path>]\n' +
      '  tsx scripts/kernel-admin.ts <db.sqlite> list\n' +
      '  tsx scripts/kernel-admin.ts <db.sqlite> status [--version <ver>] [--target <host>]\n' +
      '  tsx scripts/kernel-admin.ts <db.sqlite> verify [--version <ver>] [--target <host>] [--target-id <id>]\n' +
      '  tsx scripts/kernel-admin.ts --vendor-only verify [--version <ver>] [--vendor-dir <dir>]\n' +
      '  tsx scripts/kernel-admin.ts <db.sqlite> <workDir> register [--version <ver>] [--target <host>] [--modules-file <json>] [--transform-id <id>] [--params <json>] [--no-activate] [--expected-generation <n>]',
  );
  process.exit(2);
}

function parseFlagMap(args: string[]): { values: Record<string, string>; booleans: Set<string> } {
  const values: Record<string, string> = {};
  const booleans = new Set<string>();
  const booleanFlags = new Set(['--no-activate', '--vendor-only']);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) usage();
    if (booleanFlags.has(arg)) {
      booleans.add(arg.slice(2));
      continue;
    }
    const next = args[++i];
    if (next === undefined) usage();
    values[arg.slice(2)] = next;
  }
  return { values, booleans };
}

function parseModulesFile(filePath: string): ExecutionModuleInput[] {
  const raw = readFileSync(filePath, 'utf8');
  const parsed = parseSafeJson(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`--modules-file ${filePath} must contain a JSON array of ExecutionModuleInput objects`);
  }
  return parsed as ExecutionModuleInput[];
}

function parseJsonObject(raw: string, flagName: string): Record<string, unknown> {
  const parsed = parseSafeJson(raw);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${flagName} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function parseExpectedGeneration(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid --expected-generation: expected a non-negative decimal integer, got "${raw}"`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid --expected-generation: expected a safe non-negative integer, got "${raw}"`);
  }
  return parsed;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0) usage();

  // Cold-clone standalone vendor verification (no DB required):
  //   tsx scripts/kernel-admin.ts --vendor-only verify [--version <ver>] [--vendor-dir <dir>]
  //   tsx scripts/kernel-admin.ts verify --vendor-only [--version <ver>] [--vendor-dir <dir>]
  if (
    (argv[0] === '--vendor-only' && argv[1] === 'verify') ||
    (argv[0] === 'verify' && argv.includes('--vendor-only'))
  ) {
    const rest = argv[0] === '--vendor-only' ? argv.slice(2) : argv.slice(1);
    const { values } = parseFlagMap(rest);
    const res = verifyExecutionTarget({
      vendorOnly: true,
      version: values['version'],
      targetHost: values['target'],
      vendorVersionDir: values['vendor-dir'],
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  const dbPath = argv[0];
  if (!dbPath || dbPath.startsWith('--')) usage();

  // `<db> list`
  if (argv[1] === 'list' && argv.length === 2) {
    const rows = listDshKernelBases(dbPath);
    console.log(JSON.stringify(rows, null, 2));
    return;
  }

  // `<db> status [--version <ver>] [--target <host>]`
  if (argv[1] === 'status') {
    const { values } = parseFlagMap(argv.slice(2));
    const snapshot = getKernelStatus({
      dbPath,
      version: values['version'],
      targetHost: values['target'],
    });
    console.log(JSON.stringify(snapshot, null, 2));
    return;
  }

  // `<db> verify [--version <ver>] [--target <host>] [--target-id <id>]`
  if (argv[1] === 'verify') {
    const { values, booleans } = parseFlagMap(argv.slice(2));
    const res = verifyExecutionTarget({
      dbPath: booleans.has('vendor-only') ? undefined : dbPath,
      vendorOnly: booleans.has('vendor-only'),
      version: values['version'],
      targetHost: values['target'],
      targetId: values['target-id'],
      vendorVersionDir: values['vendor-dir'],
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  // `<db> register --work-dir <dir> ...`
  if (argv[1] === 'register') {
    const { values, booleans } = parseFlagMap(argv.slice(2));
    const workDir = values['work-dir'];
    if (!workDir) usage();
    const res = registerExecutionTarget({
      dbPath,
      workDir,
      version: values['version'],
      targetHost: values['target'] ?? 'cloudflare-workers',
      modules: values['modules-file'] ? parseModulesFile(values['modules-file']) : undefined,
      transformId: values['transform-id'],
      params: values['params'] ? parseJsonObject(values['params'], '--params') : undefined,
      baseSourcePath: values['base-source'],
      vendorVersionDir: values['vendor-dir'],
      activate: !booleans.has('no-activate'),
      expectedGeneration: parseExpectedGeneration(values['expected-generation']),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  // `<db> <workDir> <command> [flags...]`
  const workDir = argv[1];
  const command = argv[2];
  const rest = argv.slice(3);
  if (!workDir || !command) usage();

  if (command === 'status') {
    const { values } = parseFlagMap(rest);
    const snapshot = getKernelStatus({
      dbPath,
      version: values['version'],
      targetHost: values['target'],
    });
    console.log(JSON.stringify(snapshot, null, 2));
    return;
  }

  if (command === 'verify') {
    const { values, booleans } = parseFlagMap(rest);
    const res = verifyExecutionTarget({
      dbPath: booleans.has('vendor-only') ? undefined : dbPath,
      vendorOnly: booleans.has('vendor-only'),
      version: values['version'],
      targetHost: values['target'],
      targetId: values['target-id'],
      vendorVersionDir: values['vendor-dir'],
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'register') {
    const { values, booleans } = parseFlagMap(rest);
    const res = registerExecutionTarget({
      dbPath,
      workDir,
      version: values['version'],
      targetHost: values['target'] ?? 'cloudflare-workers',
      modules: values['modules-file'] ? parseModulesFile(values['modules-file']) : undefined,
      transformId: values['transform-id'],
      params: values['params'] ? parseJsonObject(values['params'], '--params') : undefined,
      baseSourcePath: values['base-source'],
      vendorVersionDir: values['vendor-dir'],
      activate: !booleans.has('no-activate'),
      expectedGeneration: parseExpectedGeneration(values['expected-generation']),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'prepare') {
    const { values } = parseFlagMap(rest);
    const res = prepareDshKernel({
      dbPath,
      workDir,
      version: values['version'],
      sourcePath: values['source'],
    });
    console.log('prepare ok');
    console.log(`  version:  ${res.version} (${res.upstreamTag})`);
    console.log(`  commit:   ${res.commit}`);
    console.log(`  digest:   ${res.runtimeArtifactSha256}`);
    console.log(`  created:  ${res.created}`);
    console.log(`  path:     ${res.artifactPath}`);
    if (res.executionTargets && res.executionTargets.length > 0) {
      for (const t of res.executionTargets) {
        console.log(`  target:   ${t.targetHost} exec=${t.executionSha256} graph=${t.moduleGraphDigest} gen=${t.generation}`);
      }
    }
    return;
  }

  usage();
}

main().catch((err: unknown) => {
  console.error(`kernel-admin failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
