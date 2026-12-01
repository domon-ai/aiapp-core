/**
 * CLI for the offline DSH automatic startup closure verification tool.
 *
 * Commands:
 *   tsx tools/dsh-startup-compat/cli.ts accept [--strict-full]
 *   tsx tools/dsh-startup-compat/cli.ts eval --version <0.2.2-rc.4|0.2.2-rc.5>
 *   tsx tools/dsh-startup-compat/cli.ts observe --version <0.2.2-rc.4|0.2.2-rc.5> [--order upstream|phased]
 *   tsx tools/dsh-startup-compat/cli.ts compare --version <0.2.2-rc.4|0.2.2-rc.5> --record <path.json>
 *   tsx tools/dsh-startup-compat/cli.ts probe-session-query --version <0.2.2-rc.4|0.2.2-rc.5> --git-dir <path>
 *   tsx tools/dsh-startup-compat/cli.ts verify-fixtures [--git-dir <path>]
 */

import { readFileSync } from 'node:fs';

import {
  compareExpectedVsObserved,
  evaluateReleaseFromFrozenFixtures,
  runFullStartupCompatAcceptance,
  runNativeWorkerdObservation,
  runSessionQueryOpenAtNeverPositiveLeg,
  SMALL_SAMPLE_ENTRIES,
  verifyAgainstUpstreamGitDir,
  verifyFrozenFixtures,
  type ObservationRunResult,
  type SupportedDshVersion,
} from './index.js';

function usage(): never {
  console.error(
    'usage:\n' +
      '  tsx tools/dsh-startup-compat/cli.ts accept [--strict-full]\n' +
      '  tsx tools/dsh-startup-compat/cli.ts eval --version <0.2.2-rc.4|0.2.2-rc.5>\n' +
      '  tsx tools/dsh-startup-compat/cli.ts observe --version <0.2.2-rc.4|0.2.2-rc.5> [--order upstream|phased]\n' +
      '  tsx tools/dsh-startup-compat/cli.ts compare --version <0.2.2-rc.4|0.2.2-rc.5> --record <path.json>\n' +
      '  tsx tools/dsh-startup-compat/cli.ts probe-session-query --version <0.2.2-rc.4|0.2.2-rc.5> --git-dir <path>\n' +
      '  tsx tools/dsh-startup-compat/cli.ts verify-fixtures [--git-dir <path>]',
  );
  process.exit(2);
}

function parseVersion(raw: string | undefined): SupportedDshVersion {
  if (raw === '0.2.2-rc.4' || raw === '0.2.2-rc.5') return raw;
  console.error(`invalid --version: ${String(raw)} (expected 0.2.2-rc.4 or 0.2.2-rc.5)`);
  process.exit(2);
}

function parseFlags(args: string[]): { flags: Record<string, string>; bools: Set<string> } {
  const flags: Record<string, string> = {};
  const bools = new Set<string>();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) usage();
    if (arg === '--strict-full') {
      bools.add('strict-full');
      continue;
    }
    const next = args[++i];
    if (!next) usage();
    flags[arg.slice(2)] = next;
  }
  return { flags, bools };
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command) usage();
  const { flags, bools } = parseFlags(rest);

  if (command === 'verify-fixtures') {
    const frozen = verifyFrozenFixtures();
    const upstream = flags['git-dir'] ? verifyAgainstUpstreamGitDir(flags['git-dir']) : null;
    const ok = frozen.ok && (upstream ? upstream.ok : true);
    console.log(JSON.stringify({ ok, frozen: { ok: frozen.ok, checkedFiles: frozen.checkedFiles, mismatches: frozen.mismatches }, upstream }, null, 2));
    if (!ok) process.exit(1);
    return;
  }

  if (command === 'eval') {
    const version = parseVersion(flags['version']);
    const expectation = evaluateReleaseFromFrozenFixtures(version);
    console.log(JSON.stringify(expectation, null, 2));
    return;
  }

  if (command === 'observe') {
    const version = parseVersion(flags['version']);
    const order = flags['order'] === 'phased' ? 'reversed-phased-order' : 'upstream-row-order';
    const expectation = evaluateReleaseFromFrozenFixtures(version);
    const observation = await runNativeWorkerdObservation({
      version,
      expectation,
      orderVariant: order,
    });
    const strictComparison = compareExpectedVsObserved({
      expectation,
      sample: SMALL_SAMPLE_ENTRIES,
      observation,
      strictUnknown: true,
    });
    console.log(JSON.stringify({ observation, strictComparison }, null, 2));
    return;
  }

  if (command === 'compare') {
    const version = parseVersion(flags['version']);
    const recordPath = flags['record'];
    if (!recordPath) usage();
    const expectation = evaluateReleaseFromFrozenFixtures(version);
    const observation = JSON.parse(readFileSync(recordPath, 'utf8')) as ObservationRunResult;
    const report = compareExpectedVsObserved({
      expectation,
      sample: SMALL_SAMPLE_ENTRIES,
      observation,
      strictUnknown: true,
    });
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exit(1);
    return;
  }

  if (command === 'probe-session-query') {
    const version = parseVersion(flags['version']);
    const gitDir = flags['git-dir'];
    if (!gitDir) usage();
    const expectation = evaluateReleaseFromFrozenFixtures(version);
    const probe = await runSessionQueryOpenAtNeverPositiveLeg({ version, gitDir });
    const sessionQuerySpec = SMALL_SAMPLE_ENTRIES.filter((s) => s.id === 'session-query-sqlite');
    const comparison = compareExpectedVsObserved({
      expectation,
      sample: sessionQuerySpec,
      observation: {
        version,
        upstreamTag: probe.upstreamTag,
        commit: probe.commit,
        observationMode: 'native-miniflare-workerd',
        unclickedBoot: true,
        orderVariant: 'upstream-row-order',
        executedKernelSha256: null,
        moduleGraphDigest: null,
        gatewayVerified: false,
        entries: [probe.observedEntry],
      },
      strictUnknown: true,
    });
    console.log(JSON.stringify({ probe, comparison }, null, 2));
    if (!probe.ok || !comparison.ok) process.exit(1);
    return;
  }

  if (command === 'accept') {
    const report = await runFullStartupCompatAcceptance();
    console.log(JSON.stringify(report, null, 2));
    const rc4 = report.releases['0.2.2-rc.4'];
    const rc5 = report.releases['0.2.2-rc.5'];
    const observableOk =
      report.fixtureVerification.ok &&
      rc4.observableSubsetComparison.ok &&
      rc4.phasedObservableSubsetComparison.ok &&
      rc5.observableSubsetComparison.ok &&
      rc5.phasedObservableSubsetComparison.ok;
    const strictFullOk =
      observableOk && rc4.strictFullSampleComparison.ok && rc5.strictFullSampleComparison.ok;

    if (bools.has('strict-full')) {
      if (!strictFullOk) process.exit(1);
    } else if (!observableOk) {
      process.exit(1);
    }
    return;
  }

  usage();
}

main().catch((err: unknown) => {
  console.error(`dsh-startup-compat failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
