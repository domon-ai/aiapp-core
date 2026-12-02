/**
 * Z175 Black-Box Acceptance Suite for Export Impact Analysis (`scripts/export-impact.ts`).
 *
 * Consumes the committed real-world fixture catalog at
 * `tests/export-impact-z17/fixtures/generated/catalog.sqlite` and its expectation contract
 * `tests/export-impact-z17/fixtures/expected-impact.json` without modifying any fixture,
 * source, or script files.
 *
 * Coverage:
 * 1. Reconciliation against all three queries in `expected-impact.json`, JSON top-level key
 *    ordering, and byte-level determinism across repeated CLI runs.
 * 2. Cross-consistency between `--summary` and `--json` (impacted counts, current/historical
 *    breakdowns, registration revocation flags, and not-impacted reason histograms).
 * 3. Exit code matrix: 0 (ok), 2 (CLI usage error), 3 (db-missing), 4 (db-incompatible for
 *    non-SQLite corrupt file and empty/schema-missing SQLite), 5 (not-registered with full
 *    JSON status payload on stdout).
 * 4. Read-only proof on `catalog.sqlite`: SHA-256 hash, absence of WAL/SHM/journal sidecars,
 *    and full-row snapshots of `app_environments`, `releases`, `entries`, and
 *    `published_exports` before query, after 1 query, and after 10 consecutive queries.
 * 5. Revocation forecast verification on a throwaway `mkdtemp` copy:
 *    - `revokePublishedExport` on `provider-pkg@1.0.0#viewX` -> `registration.revoked=true`
 *      while `impactedApps` assembly facts remain unchanged.
 *    - `revokeRelease` on `app-a-direct` active release -> `current.releaseRevoked=true`
 *      without altering `current` ownership.
 *    - `revokeEntry` on `app-a-direct` entry origin -> `current.entryRevoked=true` and
 *      `entries[0].revoked=true` without altering `current` ownership.
 *    - Per-step SHA-256 and table-snapshot invariance proving queries introduce zero writes.
 * 6. Same export name, different version isolation (`1.0.0` vs `1.1.0` for `app-g-v110`).
 * 7. Dual-entry deduplication and origin listing (`app-f-dual-entry`).
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';

import { revokeEntry, revokePublishedExport, revokeRelease } from '../../src/control/index.js';
import { repoRoot } from '../helpers/modules.js';

const CLI_TIMEOUT_MS = 60_000;
const TSX_BIN = join(repoRoot, 'node_modules', '.bin', 'tsx');
const CLI_SCRIPT = join(repoRoot, 'scripts', 'export-impact.ts');
const FIXTURE_DIR = join(repoRoot, 'tests', 'export-impact-z17', 'fixtures');
const FIXTURE_DB = join(FIXTURE_DIR, 'generated', 'catalog.sqlite');
const EXPECTED_IMPACT_PATH = join(FIXTURE_DIR, 'expected-impact.json');

const EXPECTED_TOP_LEVEL_KEYS = [
  'query',
  'status',
  'registration',
  'impactedApps',
  'notImpacted',
  'notes',
  'unprovable',
] as const;

interface CliRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface ExpectedCurrent {
  releaseId: string;
  releaseRevoked: boolean;
  entryRevoked: boolean;
  direct: boolean;
  scope: string;
  dependencyKind: string;
}

interface ExpectedEnvironment {
  environment: string;
  entries: string[];
  current: ExpectedCurrent | null;
  historicalReleases: string[];
}

interface ExpectedImpactedApp {
  appId: string;
  scenario?: string;
  environments: ExpectedEnvironment[];
}

interface ExpectedNotImpactedItem {
  appId: string;
  reason: string;
  scenario?: string;
}

interface ExpectedQueryCase {
  query: {
    packageId: string;
    version: string;
    exportName: string;
  };
  status: string;
  registration: {
    registered: boolean;
    sourceKind: string;
    exportKind: string;
    providerAppId: string | null;
    revoked: boolean;
  };
  impactedApps: ExpectedImpactedApp[];
  notImpacted: ExpectedNotImpactedItem[];
  notes: string[];
  unprovable: unknown[];
}

interface ExpectedImpactFile {
  schemaVersion: number;
  fixtureDb: string;
  scenarios: Record<string, string>;
  queries: Record<string, ExpectedQueryCase>;
}

interface ActualEntryObject {
  origin: string;
  revoked: boolean;
  isCanonical: boolean;
}

interface ActualCurrentRelease {
  releaseId: string;
  releaseRevoked: boolean;
  entryRevoked: boolean;
  direct: boolean;
  scope: string;
  dependencyKind: string;
}

interface ActualHistoricalObject {
  releaseId: string;
  revoked?: boolean;
  releaseRevoked?: boolean;
  direct?: boolean;
  scope?: string;
  dependencyKind?: string;
}

interface ActualImpactedEnvironment {
  environment: string;
  entries: Array<string | ActualEntryObject>;
  current: ActualCurrentRelease | null;
  historicalReleases: Array<string | ActualHistoricalObject>;
}

interface ActualImpactedApp {
  appId: string;
  environments: ActualImpactedEnvironment[];
}

interface ActualNotImpactedItem {
  appId: string;
  reason: string;
  detail?: string;
}

interface ActualRegistration {
  sourceKind: string;
  packageId: string;
  version?: string;
  packageVersion?: string;
  exportName: string;
  exportKind: string;
  interfaceVersion: number | null;
  artifactDigest: string;
  mediaType: string;
  byteSize: number;
  providerAppId: string | null;
  revoked: boolean;
  createdAt: string;
}

interface ActualReport {
  query: {
    dbPath: string;
    packageId: string;
    version: string;
    exportName: string;
  };
  status: string;
  registration: ActualRegistration | null;
  impactedApps: ActualImpactedApp[];
  notImpacted: ActualNotImpactedItem[];
  notes: string[];
  unprovable: unknown[];
}

interface CatalogReadOnlySnapshot {
  appEnvironments: Array<{
    app_id: string;
    environment: string;
    active_release_id: string | null;
    release_generation: number;
  }>;
  releases: Array<{
    id: string;
    app_id: string;
    environment: string;
    revoked: number;
  }>;
  entries: Array<{
    origin: string;
    app_id: string;
    environment: string;
    revoked: number;
    binding_generation: number;
    is_canonical: number;
  }>;
  publishedExports: Array<{
    source_kind: string;
    package_id: string;
    package_version: string;
    export_name: string;
    revoked: number;
  }>;
  sidecars: {
    wal: boolean;
    shm: boolean;
    journal: boolean;
  };
}

interface ParsedSummary {
  queryLine: string;
  databaseLine: string;
  statusLine: string;
  registrationLine: string;
  impactedAppsCount: number;
  currentEnvCount: number;
  currentReleaseRevokedCount: number;
  historicalEnvCount: number;
  historicalReleasesCount: number;
  appLines: string[];
  notImpactedCount: number;
  reasonCounts: Record<string, number>;
  unprovableCount: number;
  notesCount: number;
}

function loadExpectedImpact(): ExpectedImpactFile {
  return JSON.parse(readFileSync(EXPECTED_IMPACT_PATH, 'utf8')) as ExpectedImpactFile;
}

function runExportImpactCli(args: string[]): Promise<CliRunResult> {
  return new Promise((resolve) => {
    execFile(
      TSX_BIN,
      [CLI_SCRIPT, ...args],
      { cwd: repoRoot, encoding: 'utf8', timeout: CLI_TIMEOUT_MS },
      (err, stdout, stderr) => {
        if (err === null) {
          resolve({ exitCode: 0, stdout, stderr });
          return;
        }
        const code = typeof err.code === 'number' ? err.code : 1;
        resolve({ exitCode: code, stdout, stderr });
      },
    );
  });
}

function buildQueryArgs(
  dbPath: string,
  q: { packageId: string; version: string; exportName: string },
  format?: '--json' | '--summary',
): string[] {
  const args = [
    '--db',
    dbPath,
    '--package',
    q.packageId,
    '--version',
    q.version,
    '--export',
    q.exportName,
  ];
  if (format) {
    args.push(format);
  }
  return args;
}

function parseJsonReport(stdout: string): ActualReport {
  const parsed: unknown = JSON.parse(stdout);
  expect(parsed).not.toBeNull();
  expect(typeof parsed).toBe('object');
  expect(Array.isArray(parsed)).toBe(false);
  return parsed as ActualReport;
}

function entryOrigin(entry: string | ActualEntryObject): string {
  return typeof entry === 'string' ? entry : entry.origin;
}

function historicalReleaseId(item: string | ActualHistoricalObject): string {
  return typeof item === 'string' ? item : item.releaseId;
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function snapshotCatalogReadOnly(dbPath: string): CatalogReadOnlySnapshot {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const appEnvironments = db
      .prepare(
        `SELECT app_id, environment, active_release_id, release_generation
         FROM app_environments
         ORDER BY app_id, environment`,
      )
      .all() as CatalogReadOnlySnapshot['appEnvironments'];

    const releases = db
      .prepare(
        `SELECT id, app_id, environment, revoked
         FROM releases
         ORDER BY id`,
      )
      .all() as CatalogReadOnlySnapshot['releases'];

    const entries = db
      .prepare(
        `SELECT origin, app_id, environment, revoked, binding_generation, is_canonical
         FROM entries
         ORDER BY origin`,
      )
      .all() as CatalogReadOnlySnapshot['entries'];

    const publishedExports = db
      .prepare(
        `SELECT source_kind, package_id, package_version, export_name, revoked
         FROM published_exports
         ORDER BY source_kind, package_id, package_version, export_name`,
      )
      .all() as CatalogReadOnlySnapshot['publishedExports'];

    return {
      appEnvironments,
      releases,
      entries,
      publishedExports,
      sidecars: {
        wal: existsSync(`${dbPath}-wal`),
        shm: existsSync(`${dbPath}-shm`),
        journal: existsSync(`${dbPath}-journal`),
      },
    };
  } finally {
    db.close();
  }
}

function parseSummaryOutput(stdout: string): ParsedSummary {
  const lines = stdout.trimEnd().split('\n');
  const queryLine = lines.find((l) => l.startsWith('Query: ')) ?? '';
  const databaseLine = lines.find((l) => l.startsWith('Database: ')) ?? '';
  const statusLine = lines.find((l) => l.startsWith('Status: ')) ?? '';
  const registrationLine = lines.find((l) => l.startsWith('Registration: ')) ?? '';

  const impactedHeader = lines.find((l) => l.startsWith('Impacted Apps: ')) ?? '';
  const impactedMatch =
    /^Impacted Apps: (\d+) \(current-env=(\d+), current-release-revoked=(\d+), historical-env=(\d+), historical-releases=(\d+)\)$/.exec(
      impactedHeader,
    );
  if (!impactedMatch) {
    throw new Error(`Unexpected Impacted Apps header in summary output: ${JSON.stringify(impactedHeader)}`);
  }

  const appLines = lines.filter((l) => l.startsWith('  - App: '));

  const notImpactedIdx = lines.findIndex((l) => l.startsWith('Not Impacted: '));
  if (notImpactedIdx === -1) {
    throw new Error('Missing "Not Impacted:" section in summary output');
  }
  const notImpactedMatch = /^Not Impacted: (\d+)$/.exec(lines[notImpactedIdx]!);
  if (!notImpactedMatch) {
    throw new Error(`Unexpected Not Impacted header: ${JSON.stringify(lines[notImpactedIdx])}`);
  }

  const reasonCounts: Record<string, number> = {};
  for (let i = notImpactedIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.startsWith('  ')) break;
    const m = /^  ([^:\s]+): (\d+)$/.exec(line);
    if (m) {
      reasonCounts[m[1]!] = Number(m[2]!);
    }
  }

  const unprovableLine = lines.find((l) => l.startsWith('Unprovable: ')) ?? '';
  const unprovableMatch = /^Unprovable: (\d+)$/.exec(unprovableLine);
  if (!unprovableMatch) {
    throw new Error(`Unexpected Unprovable header: ${JSON.stringify(unprovableLine)}`);
  }

  const notesLine = lines.find((l) => l.startsWith('Notes: ')) ?? '';
  const notesMatch = /^Notes: (\d+)$/.exec(notesLine);
  if (!notesMatch) {
    throw new Error(`Unexpected Notes header: ${JSON.stringify(notesLine)}`);
  }

  return {
    queryLine,
    databaseLine,
    statusLine,
    registrationLine,
    impactedAppsCount: Number(impactedMatch[1]!),
    currentEnvCount: Number(impactedMatch[2]!),
    currentReleaseRevokedCount: Number(impactedMatch[3]!),
    historicalEnvCount: Number(impactedMatch[4]!),
    historicalReleasesCount: Number(impactedMatch[5]!),
    appLines,
    notImpactedCount: Number(notImpactedMatch[1]!),
    reasonCounts,
    unprovableCount: Number(unprovableMatch[1]!),
    notesCount: Number(notesMatch[1]!),
  };
}

test.describe('Z175 black-box acceptance: export-impact CLI', () => {
  test('1. expected-impact.json reconciliation, top-level key order, and byte-level determinism', async () => {
    const expectedFile = loadExpectedImpact();
    expect(expectedFile.schemaVersion).toBe(1);
    const queryKeys = Object.keys(expectedFile.queries);
    expect(queryKeys).toEqual([
      'provider-pkg@1.0.0#viewX',
      'provider-pkg@1.1.0#viewX',
      'provider-pkg@0.9.0#viewX',
    ]);

    for (const queryKey of queryKeys) {
      const expected = expectedFile.queries[queryKey]!;
      const args = buildQueryArgs(FIXTURE_DB, expected.query, '--json');

      const run1 = await runExportImpactCli(args);
      const run2 = await runExportImpactCli(args);

      expect(run1.exitCode, `${queryKey} run1 exitCode`).toBe(0);
      expect(run1.stderr, `${queryKey} run1 stderr`).toBe('');
      expect(run2.exitCode, `${queryKey} run2 exitCode`).toBe(0);
      expect(run2.stderr, `${queryKey} run2 stderr`).toBe('');

      // Byte-for-byte determinism across two independent runs
      expect(
        Buffer.compare(Buffer.from(run1.stdout, 'utf8'), Buffer.from(run2.stdout, 'utf8')),
        `${queryKey} stdout must be byte-identical across repeated runs`,
      ).toBe(0);

      const report = parseJsonReport(run1.stdout);

      // Strict deterministic top-level JSON key order
      expect(Object.keys(report), `${queryKey} top-level key order`).toEqual([...EXPECTED_TOP_LEVEL_KEYS]);

      // Query & status
      expect(report.query).toEqual({
        dbPath: FIXTURE_DB,
        packageId: expected.query.packageId,
        version: expected.query.version,
        exportName: expected.query.exportName,
      });
      expect(report.status, `${queryKey} status`).toBe(expected.status);

      // Registration
      expect(expected.registration.registered).toBe(true);
      expect(report.registration, `${queryKey} registration must be present`).not.toBeNull();
      const reg = report.registration!;
      expect(reg.sourceKind).toBe(expected.registration.sourceKind);
      expect(reg.packageId).toBe(expected.query.packageId);
      expect(reg.version ?? reg.packageVersion).toBe(expected.query.version);
      expect(reg.exportName).toBe(expected.query.exportName);
      expect(reg.exportKind).toBe(expected.registration.exportKind);
      expect(reg.providerAppId).toBe(expected.registration.providerAppId);
      expect(reg.revoked).toBe(expected.registration.revoked);

      // Impacted apps reconciliation
      expect(
        report.impactedApps.map((a) => a.appId),
        `${queryKey} impactedApps appId set`,
      ).toEqual(expected.impactedApps.map((a) => a.appId));

      for (let i = 0; i < expected.impactedApps.length; i++) {
        const expApp = expected.impactedApps[i]!;
        const actApp = report.impactedApps[i]!;
        expect(actApp.appId).toBe(expApp.appId);
        expect(actApp.environments.length).toBe(expApp.environments.length);

        for (let j = 0; j < expApp.environments.length; j++) {
          const expEnv = expApp.environments[j]!;
          const actEnv = actApp.environments[j]!;
          expect(actEnv.environment).toBe(expEnv.environment);
          expect(actEnv.entries.map(entryOrigin)).toEqual(expEnv.entries);

          if (expEnv.current === null) {
            expect(actEnv.current, `${queryKey} ${expApp.appId} current`).toBeNull();
          } else {
            expect(actEnv.current, `${queryKey} ${expApp.appId} current`).not.toBeNull();
            expect(actEnv.current).toEqual(expEnv.current);
          }

          expect(actEnv.historicalReleases.length).toBe(expEnv.historicalReleases.length);
          expect(actEnv.historicalReleases.map(historicalReleaseId)).toEqual(expEnv.historicalReleases);
        }
      }

      // Not impacted reconciliation (appId + reason)
      expect(
        report.notImpacted.map((item) => ({ appId: item.appId, reason: item.reason })),
        `${queryKey} notImpacted appId+reason`,
      ).toEqual(expected.notImpacted.map((item) => ({ appId: item.appId, reason: item.reason })));

      // Unprovable
      expect(report.unprovable).toEqual(expected.unprovable);
    }
  });

  test('2. --summary output is consistent with --json across all expected queries', async () => {
    const expectedFile = loadExpectedImpact();

    for (const [queryKey, expected] of Object.entries(expectedFile.queries)) {
      const jsonRun = await runExportImpactCli(buildQueryArgs(FIXTURE_DB, expected.query, '--json'));
      const summaryRun1 = await runExportImpactCli(buildQueryArgs(FIXTURE_DB, expected.query, '--summary'));
      const summaryRun2 = await runExportImpactCli(buildQueryArgs(FIXTURE_DB, expected.query, '--summary'));

      expect(jsonRun.exitCode, `${queryKey} --json exitCode`).toBe(0);
      expect(summaryRun1.exitCode, `${queryKey} --summary exitCode`).toBe(0);
      expect(summaryRun1.stderr, `${queryKey} --summary stderr`).toBe('');
      expect(summaryRun2.stdout, `${queryKey} --summary determinism`).toBe(summaryRun1.stdout);

      const report = parseJsonReport(jsonRun.stdout);
      const summary = parseSummaryOutput(summaryRun1.stdout);

      expect(summary.queryLine).toBe(
        `Query: ${report.query.packageId}@${report.query.version}#${report.query.exportName}`,
      );
      expect(summary.databaseLine).toBe(`Database: ${report.query.dbPath}`);
      expect(summary.statusLine).toBe(`Status: ${report.status}`);

      // Registration status reflection
      expect(report.registration).not.toBeNull();
      const isRevoked = report.registration!.revoked;
      expect(summary.registrationLine).toContain(
        isRevoked ? 'revoked=true [REVOKED]' : 'revoked=false [active]',
      );
      expect(summary.registrationLine).toContain(`kind=${report.registration!.exportKind}`);
      expect(summary.registrationLine).toContain(`source=${report.registration!.sourceKind}`);

      // Impacted Apps counters derived from --json
      let expectedCurrentEnv = 0;
      let expectedCurrentRevoked = 0;
      let expectedHistEnv = 0;
      let expectedHistReleases = 0;
      for (const app of report.impactedApps) {
        for (const env of app.environments) {
          if (env.current !== null) {
            expectedCurrentEnv++;
            if (env.current.releaseRevoked) expectedCurrentRevoked++;
          }
          if (env.historicalReleases.length > 0) {
            expectedHistEnv++;
            expectedHistReleases += env.historicalReleases.length;
          }
        }
      }

      expect(summary.impactedAppsCount).toBe(report.impactedApps.length);
      expect(summary.currentEnvCount).toBe(expectedCurrentEnv);
      expect(summary.currentReleaseRevokedCount).toBe(expectedCurrentRevoked);
      expect(summary.historicalEnvCount).toBe(expectedHistEnv);
      expect(summary.historicalReleasesCount).toBe(expectedHistReleases);
      expect(summary.appLines).toEqual(report.impactedApps.map((a) => `  - App: ${a.appId}`));

      // Per-app details appear consistently in summary body
      for (const app of report.impactedApps) {
        for (const env of app.environments) {
          expect(summaryRun1.stdout).toContain(`env=${env.environment} | entries(${env.entries.length}):`);
          if (env.current !== null) {
            expect(summaryRun1.stdout).toContain(
              `current: release=${env.current.releaseId} | releaseRevoked=${env.current.releaseRevoked} | entryRevoked=${env.current.entryRevoked} | direct=${env.current.direct} | scope=${env.current.scope} | dependencyKind=${env.current.dependencyKind}`,
            );
          } else {
            expect(summaryRun1.stdout).toContain('current: (none)');
          }
          expect(summaryRun1.stdout).toContain(`historical(${env.historicalReleases.length}):`);
        }
      }

      // Not Impacted total & reason distribution
      expect(summary.notImpactedCount).toBe(report.notImpacted.length);
      const expectedReasons: Record<string, number> = {
        'selects-other-export-of-same-package': 0,
        'service-caller-only': 0,
        'no-reference': 0,
      };
      for (const item of report.notImpacted) {
        expectedReasons[item.reason] = (expectedReasons[item.reason] ?? 0) + 1;
      }
      expect(summary.reasonCounts).toEqual(expectedReasons);
      const reasonSum = Object.values(summary.reasonCounts).reduce((acc, n) => acc + n, 0);
      expect(reasonSum).toBe(summary.notImpactedCount);

      // Unprovable & Notes counts
      expect(summary.unprovableCount).toBe(report.unprovable.length);
      expect(summary.notesCount).toBe(report.notes.length);
    }
  });

  test('3. exit code matrix: db-missing (3), db-incompatible (4), not-registered (5), usage error (2)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'z175-exit-matrix-'));
    try {
      // 3: db-missing
      const missingDb = join(tempDir, 'does-not-exist.sqlite');
      const missingRun = await runExportImpactCli([
        '--db',
        missingDb,
        '--package',
        'provider-pkg',
        '--version',
        '1.0.0',
        '--export',
        'viewX',
        '--json',
      ]);
      expect(missingRun.exitCode).toBe(3);
      expect(missingRun.stderr).toContain('database missing');
      const missingReport = parseJsonReport(missingRun.stdout);
      expect(Object.keys(missingReport)).toEqual([...EXPECTED_TOP_LEVEL_KEYS]);
      expect(missingReport.status).toBe('db-missing');
      expect(missingReport.registration).toBeNull();
      expect(missingReport.impactedApps).toEqual([]);
      expect(missingReport.notImpacted).toEqual([]);

      // 4: db-incompatible (non-SQLite corrupt text file — must NEVER silently return empty ok / exit 0)
      const corruptDb = join(tempDir, 'not-a-sqlite.sqlite');
      writeFileSync(corruptDb, 'this is plain text, definitely not a valid SQLite header\n', 'utf8');
      const corruptRun = await runExportImpactCli([
        '--db',
        corruptDb,
        '--package',
        'provider-pkg',
        '--version',
        '1.0.0',
        '--export',
        'viewX',
        '--json',
      ]);
      expect(corruptRun.exitCode).toBe(4);
      expect(corruptRun.stderr).toContain('database incompatible');
      const corruptReport = parseJsonReport(corruptRun.stdout);
      expect(Object.keys(corruptReport)).toEqual([...EXPECTED_TOP_LEVEL_KEYS]);
      expect(corruptReport.status).toBe('db-incompatible');
      expect(corruptReport.registration).toBeNull();
      expect(corruptReport.impactedApps).toEqual([]);
      expect(corruptReport.notImpacted).toEqual([]);

      // 4: db-incompatible (valid SQLite file missing catalog tables — also must NOT silently exit 0)
      const wrongSchemaDb = join(tempDir, 'wrong-schema.sqlite');
      const initWrong = new DatabaseSync(wrongSchemaDb);
      try {
        initWrong.exec('CREATE TABLE unrelated(id INTEGER PRIMARY KEY)');
      } finally {
        initWrong.close();
      }
      const wrongSchemaRun = await runExportImpactCli([
        '--db',
        wrongSchemaDb,
        '--package',
        'provider-pkg',
        '--version',
        '1.0.0',
        '--export',
        'viewX',
        '--json',
      ]);
      expect(wrongSchemaRun.exitCode).toBe(4);
      expect(wrongSchemaRun.stderr).toContain('database incompatible');
      const wrongSchemaReport = parseJsonReport(wrongSchemaRun.stdout);
      expect(wrongSchemaReport.status).toBe('db-incompatible');

      // 5: not-registered (--export nope) — must still output full JSON status object on stdout
      const notRegRun = await runExportImpactCli([
        '--db',
        FIXTURE_DB,
        '--package',
        'provider-pkg',
        '--version',
        '1.0.0',
        '--export',
        'nope',
        '--json',
      ]);
      expect(notRegRun.exitCode).toBe(5);
      expect(notRegRun.stderr).toContain('export not registered');
      const notRegReport = parseJsonReport(notRegRun.stdout);
      expect(Object.keys(notRegReport)).toEqual([...EXPECTED_TOP_LEVEL_KEYS]);
      expect(notRegReport.status).toBe('not-registered');
      expect(notRegReport.query).toEqual({
        dbPath: FIXTURE_DB,
        packageId: 'provider-pkg',
        version: '1.0.0',
        exportName: 'nope',
      });
      expect(notRegReport.registration).toBeNull();
      expect(notRegReport.impactedApps).toEqual([]);
      expect(notRegReport.notImpacted).toEqual([]);

      // 2: missing --version (CLI usage error)
      const missingVersionRun = await runExportImpactCli([
        '--db',
        FIXTURE_DB,
        '--package',
        'provider-pkg',
        '--export',
        'viewX',
        '--json',
      ]);
      expect(missingVersionRun.exitCode).toBe(2);
      expect(missingVersionRun.stdout).toBe('');
      expect(missingVersionRun.stderr).toContain('--version');
      expect(missingVersionRun.stderr).toContain('usage:');

      // 2: unknown option
      const unknownArgRun = await runExportImpactCli([
        '--db',
        FIXTURE_DB,
        '--package',
        'provider-pkg',
        '--version',
        '1.0.0',
        '--export',
        'viewX',
        '--bogus',
      ]);
      expect(unknownArgRun.exitCode).toBe(2);
      expect(unknownArgRun.stderr).toContain('unknown argument');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('4. read-only proof on fixture catalog.sqlite before, after 1 query, and after 10 consecutive queries', async () => {
    const hashBefore = sha256File(FIXTURE_DB);
    const snapBefore = snapshotCatalogReadOnly(FIXTURE_DB);

    // Sanity-check key fixture facts from read-only snapshot
    expect(snapBefore.sidecars).toEqual({ wal: false, shm: false, journal: false });
    expect(snapBefore.appEnvironments.length).toBe(7);
    const appEEnv = snapBefore.appEnvironments.find((row) => row.app_id === 'app-e-historical');
    expect(appEEnv?.release_generation).toBe(2);
    expect(snapBefore.publishedExports.length).toBe(5);
    expect(snapBefore.entries.length).toBe(8);

    // Run 1 query and verify zero mutation
    const firstRun = await runExportImpactCli([
      '--db',
      FIXTURE_DB,
      '--package',
      'provider-pkg',
      '--version',
      '1.0.0',
      '--export',
      'viewX',
      '--json',
    ]);
    expect(firstRun.exitCode).toBe(0);

    const hashAfter1 = sha256File(FIXTURE_DB);
    const snapAfter1 = snapshotCatalogReadOnly(FIXTURE_DB);
    expect(hashAfter1).toBe(hashBefore);
    expect(snapAfter1).toEqual(snapBefore);

    // Run 10 consecutive queries (mixing versions, formats, and not-registered)
    const tenQueries: Array<{ args: string[]; expectedExit: number }> = [
      { args: ['--db', FIXTURE_DB, '--package', 'provider-pkg', '--version', '1.0.0', '--export', 'viewX', '--json'], expectedExit: 0 },
      { args: ['--db', FIXTURE_DB, '--package', 'provider-pkg', '--version', '1.0.0', '--export', 'viewX', '--summary'], expectedExit: 0 },
      { args: ['--db', FIXTURE_DB, '--package', 'provider-pkg', '--version', '1.1.0', '--export', 'viewX', '--json'], expectedExit: 0 },
      { args: ['--db', FIXTURE_DB, '--package', 'provider-pkg', '--version', '1.1.0', '--export', 'viewX', '--summary'], expectedExit: 0 },
      { args: ['--db', FIXTURE_DB, '--package', 'provider-pkg', '--version', '0.9.0', '--export', 'viewX', '--json'], expectedExit: 0 },
      { args: ['--db', FIXTURE_DB, '--package', 'provider-pkg', '--version', '0.9.0', '--export', 'viewX', '--summary'], expectedExit: 0 },
      { args: ['--db', FIXTURE_DB, '--package', 'provider-pkg', '--version', '1.0.0', '--export', 'viewY', '--json'], expectedExit: 0 },
      { args: ['--db', FIXTURE_DB, '--package', 'wrapper-pkg', '--version', '1.0.0', '--export', 'wrapperQ', '--json'], expectedExit: 0 },
      { args: ['--db', FIXTURE_DB, '--package', 'provider-pkg', '--version', '1.0.0', '--export', 'nope', '--json'], expectedExit: 5 },
      { args: ['--db', FIXTURE_DB, '--package', 'provider-pkg', '--version', '1.0.0', '--export', 'viewX', '--json'], expectedExit: 0 },
    ];

    for (let i = 0; i < tenQueries.length; i++) {
      const q = tenQueries[i]!;
      const res = await runExportImpactCli(q.args);
      expect(res.exitCode, `consecutive run #${i + 1} exitCode`).toBe(q.expectedExit);
    }

    const hashAfter10 = sha256File(FIXTURE_DB);
    const snapAfter10 = snapshotCatalogReadOnly(FIXTURE_DB);
    expect(hashAfter10).toBe(hashBefore);
    expect(snapAfter10.appEnvironments).toEqual(snapBefore.appEnvironments);
    expect(snapAfter10.releases).toEqual(snapBefore.releases);
    expect(snapAfter10.entries).toEqual(snapBefore.entries);
    expect(snapAfter10.publishedExports).toEqual(snapBefore.publishedExports);
    expect(snapAfter10.sidecars).toEqual({ wal: false, shm: false, journal: false });
  });

  test('5. revocation forecast verification on throwaway mkdtemp copy (published_export, release, and entry)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'z175-revoke-check-'));
    const tempDb = join(tempDir, 'catalog.sqlite');

    try {
      copyFileSync(FIXTURE_DB, tempDb);
      const query = { packageId: 'provider-pkg', version: '1.0.0', exportName: 'viewX' };

      // Baseline before any revocation
      const hashBaseBefore = sha256File(tempDb);
      const snapBaseBefore = snapshotCatalogReadOnly(tempDb);

      const baseRun = await runExportImpactCli(buildQueryArgs(tempDb, query, '--json'));
      expect(baseRun.exitCode).toBe(0);
      const baseReport = parseJsonReport(baseRun.stdout);
      expect(baseReport.registration?.revoked).toBe(false);

      expect(sha256File(tempDb)).toBe(hashBaseBefore);
      expect(snapshotCatalogReadOnly(tempDb)).toEqual(snapBaseBefore);

      // -----------------------------------------------------------------------
      // Step 1: revokePublishedExport on provider-pkg@1.0.0#viewX
      // -----------------------------------------------------------------------
      const revokeExportRes = revokePublishedExport({
        dbPath: tempDb,
        packageId: 'provider-pkg',
        version: '1.0.0',
        exportName: 'viewX',
      });
      expect(revokeExportRes).toEqual({ revoked: true });

      const hashAfterExportRevoke = sha256File(tempDb);
      const snapAfterExportRevoke = snapshotCatalogReadOnly(tempDb);
      expect(hashAfterExportRevoke).not.toBe(hashBaseBefore);

      // Confirm DB mutation was strictly limited to published_exports(provider-pkg@1.0.0#viewX).revoked
      expect(snapAfterExportRevoke.appEnvironments).toEqual(snapBaseBefore.appEnvironments);
      expect(snapAfterExportRevoke.releases).toEqual(snapBaseBefore.releases);
      expect(snapAfterExportRevoke.entries).toEqual(snapBaseBefore.entries);
      expect(snapAfterExportRevoke.publishedExports).toEqual(
        snapBaseBefore.publishedExports.map((row) =>
          row.package_id === 'provider-pkg' &&
          row.package_version === '1.0.0' &&
          row.export_name === 'viewX'
            ? { ...row, revoked: 1 }
            : row,
        ),
      );

      // Query after export revocation: registration.revoked=true, impactedApps unchanged
      const afterExportJson = await runExportImpactCli(buildQueryArgs(tempDb, query, '--json'));
      const afterExportSummary = await runExportImpactCli(buildQueryArgs(tempDb, query, '--summary'));
      expect(afterExportJson.exitCode).toBe(0);
      expect(afterExportSummary.exitCode).toBe(0);

      const reportAfterExport = parseJsonReport(afterExportJson.stdout);
      expect(reportAfterExport.status).toBe('ok');
      expect(reportAfterExport.registration).not.toBeNull();
      expect(reportAfterExport.registration!.revoked).toBe(true);
      expect(reportAfterExport.impactedApps).toEqual(baseReport.impactedApps);
      expect(reportAfterExport.notImpacted).toEqual(baseReport.notImpacted);
      expect(afterExportSummary.stdout).toContain('revoked=true [REVOKED]');
      expect(afterExportSummary.stdout).toContain('Impacted Apps: 4');

      // Query itself must not modify the DB
      expect(sha256File(tempDb)).toBe(hashAfterExportRevoke);
      expect(snapshotCatalogReadOnly(tempDb)).toEqual(snapAfterExportRevoke);

      // -----------------------------------------------------------------------
      // Step 2: revokeRelease on app-a-direct's active release
      // -----------------------------------------------------------------------
      const appABase = baseReport.impactedApps.find((a) => a.appId === 'app-a-direct');
      expect(appABase).toBeDefined();
      const appAReleaseId = appABase!.environments[0]!.current!.releaseId;

      const revokeRelRes = revokeRelease({
        dbPath: tempDb,
        appId: 'app-a-direct',
        environment: 'local',
        releaseId: appAReleaseId,
      });
      expect(revokeRelRes).toEqual({ releaseId: appAReleaseId, revoked: true });

      const hashAfterReleaseRevoke = sha256File(tempDb);
      const snapAfterReleaseRevoke = snapshotCatalogReadOnly(tempDb);
      expect(hashAfterReleaseRevoke).not.toBe(hashAfterExportRevoke);

      // Confirm DB mutation was strictly limited to releases(appAReleaseId).revoked
      expect(snapAfterReleaseRevoke.appEnvironments).toEqual(snapAfterExportRevoke.appEnvironments);
      expect(snapAfterReleaseRevoke.entries).toEqual(snapAfterExportRevoke.entries);
      expect(snapAfterReleaseRevoke.publishedExports).toEqual(snapAfterExportRevoke.publishedExports);
      expect(snapAfterReleaseRevoke.releases).toEqual(
        snapAfterExportRevoke.releases.map((row) =>
          row.id === appAReleaseId ? { ...row, revoked: 1 } : row,
        ),
      );

      // Query after release revocation: releaseRevoked=true without changing current ownership
      const afterRelJson = await runExportImpactCli(buildQueryArgs(tempDb, query, '--json'));
      const afterRelSummary = await runExportImpactCli(buildQueryArgs(tempDb, query, '--summary'));
      expect(afterRelJson.exitCode).toBe(0);
      expect(afterRelSummary.exitCode).toBe(0);

      const reportAfterRel = parseJsonReport(afterRelJson.stdout);
      expect(reportAfterRel.status).toBe('ok');
      expect(reportAfterRel.registration!.revoked).toBe(true);
      expect(reportAfterRel.impactedApps.map((a) => a.appId)).toEqual(
        baseReport.impactedApps.map((a) => a.appId),
      );

      const appAAfterRel = reportAfterRel.impactedApps.find((a) => a.appId === 'app-a-direct')!;
      const appAEnvAfterRel = appAAfterRel.environments[0]!;
      expect(appAEnvAfterRel.current).toEqual({
        ...appABase!.environments[0]!.current!,
        releaseRevoked: true,
        entryRevoked: false,
      });
      expect(appAEnvAfterRel.historicalReleases).toEqual([]);

      // Non-revoked impacted apps remain identical to baseline
      for (const otherId of ['app-b-indirect', 'app-e-historical', 'app-f-dual-entry']) {
        expect(reportAfterRel.impactedApps.find((a) => a.appId === otherId)).toEqual(
          baseReport.impactedApps.find((a) => a.appId === otherId),
        );
      }

      // Notes and summary explicitly reflect the revoked active release
      expect(reportAfterRel.notes.some((n) => n.includes(`app-a-direct/local@${appAReleaseId}`))).toBe(true);
      expect(afterRelSummary.stdout).toContain('current-release-revoked=1');
      expect(afterRelSummary.stdout).toContain('releaseRevoked=true | entryRevoked=false');

      // Query itself must not modify the DB
      expect(sha256File(tempDb)).toBe(hashAfterReleaseRevoke);
      expect(snapshotCatalogReadOnly(tempDb)).toEqual(snapAfterReleaseRevoke);

      // -----------------------------------------------------------------------
      // Step 3: revokeEntry on app-a-direct's origin -> entryRevoked=true, current unchanged
      // -----------------------------------------------------------------------
      const revokeEntryRes = revokeEntry({
        dbPath: tempDb,
        origin: 'http://127.0.0.1:4101',
      });
      expect(revokeEntryRes.revoked).toBe(true);

      const hashAfterEntryRevoke = sha256File(tempDb);
      const snapAfterEntryRevoke = snapshotCatalogReadOnly(tempDb);
      expect(hashAfterEntryRevoke).not.toBe(hashAfterReleaseRevoke);

      // Confirm DB mutation was strictly limited to entries(http://127.0.0.1:4101)
      expect(snapAfterEntryRevoke.appEnvironments).toEqual(snapAfterReleaseRevoke.appEnvironments);
      expect(snapAfterEntryRevoke.releases).toEqual(snapAfterReleaseRevoke.releases);
      expect(snapAfterEntryRevoke.publishedExports).toEqual(snapAfterReleaseRevoke.publishedExports);
      expect(snapAfterEntryRevoke.entries).toEqual(
        snapAfterReleaseRevoke.entries.map((row) =>
          row.origin === 'http://127.0.0.1:4101'
            ? { ...row, revoked: 1, binding_generation: row.binding_generation + 1 }
            : row,
        ),
      );

      const afterEntryJson = await runExportImpactCli(buildQueryArgs(tempDb, query, '--json'));
      const afterEntrySummary = await runExportImpactCli(buildQueryArgs(tempDb, query, '--summary'));
      expect(afterEntryJson.exitCode).toBe(0);
      expect(afterEntrySummary.exitCode).toBe(0);

      const reportAfterEntry = parseJsonReport(afterEntryJson.stdout);
      const appAAfterEntry = reportAfterEntry.impactedApps.find((a) => a.appId === 'app-a-direct')!;
      const appAEnvAfterEntry = appAAfterEntry.environments[0]!;
      expect(appAEnvAfterEntry.current).toEqual({
        ...appABase!.environments[0]!.current!,
        releaseRevoked: true,
        entryRevoked: true,
      });
      expect(appAEnvAfterEntry.entries).toEqual([
        { isCanonical: true, origin: 'http://127.0.0.1:4101', revoked: true },
      ]);
      expect(afterEntrySummary.stdout).toContain('releaseRevoked=true | entryRevoked=true');
      expect(afterEntrySummary.stdout).toContain('http://127.0.0.1:4101[canonical,REVOKED]');

      // Query itself must not modify the DB
      expect(sha256File(tempDb)).toBe(hashAfterEntryRevoke);
      expect(snapshotCatalogReadOnly(tempDb)).toEqual(snapAfterEntryRevoke);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('6. same export name, different version isolation (1.0.0 vs 1.1.0 for app-g-v110)', async () => {
    const run100 = await runExportImpactCli([
      '--db',
      FIXTURE_DB,
      '--package',
      'provider-pkg',
      '--version',
      '1.0.0',
      '--export',
      'viewX',
      '--json',
    ]);
    const run110 = await runExportImpactCli([
      '--db',
      FIXTURE_DB,
      '--package',
      'provider-pkg',
      '--version',
      '1.1.0',
      '--export',
      'viewX',
      '--json',
    ]);

    expect(run100.exitCode).toBe(0);
    expect(run110.exitCode).toBe(0);

    const report100 = parseJsonReport(run100.stdout);
    const report110 = parseJsonReport(run110.stdout);

    // 1.0.0: app-g-v110 MUST NOT be in impactedApps, and MUST be in notImpacted
    expect(report100.impactedApps.some((a) => a.appId === 'app-g-v110')).toBe(false);
    const gNotImpacted = report100.notImpacted.find((item) => item.appId === 'app-g-v110');
    expect(gNotImpacted).toBeDefined();
    expect(gNotImpacted!.reason).toBe('selects-other-export-of-same-package');

    // 1.1.0: impactedApps MUST be exactly [app-g-v110]
    expect(report110.impactedApps.map((a) => a.appId)).toEqual(['app-g-v110']);
    const appGEnv = report110.impactedApps[0]!.environments[0]!;
    expect(appGEnv.current).not.toBeNull();
    expect(appGEnv.current!.direct).toBe(true);
    expect(appGEnv.current!.scope).toBe('static');
    expect(appGEnv.entries.map(entryOrigin)).toEqual(['http://127.0.0.1:4108']);

    // Notes on both versions highlight same-name other registered versions
    expect(report100.notes.some((n) => n.includes('1.1.0'))).toBe(true);
    expect(report110.notes.some((n) => n.includes('1.0.0'))).toBe(true);
  });

  test('7. dual-entry app (app-f-dual-entry) appears once in impactedApps with both origins', async () => {
    const jsonRun = await runExportImpactCli([
      '--db',
      FIXTURE_DB,
      '--package',
      'provider-pkg',
      '--version',
      '1.0.0',
      '--export',
      'viewX',
      '--json',
    ]);
    const summaryRun = await runExportImpactCli([
      '--db',
      FIXTURE_DB,
      '--package',
      'provider-pkg',
      '--version',
      '1.0.0',
      '--export',
      'viewX',
      '--summary',
    ]);

    expect(jsonRun.exitCode).toBe(0);
    expect(summaryRun.exitCode).toBe(0);

    const report = parseJsonReport(jsonRun.stdout);
    const appFMatches = report.impactedApps.filter((a) => a.appId === 'app-f-dual-entry');
    expect(appFMatches).toHaveLength(1);

    const appF = appFMatches[0]!;
    expect(appF.environments).toHaveLength(1);
    const env = appF.environments[0]!;
    expect(env.environment).toBe('local');
    expect(env.entries).toEqual([
      { isCanonical: true, origin: 'http://127.0.0.1:4106', revoked: false },
      { isCanonical: false, origin: 'http://127.0.0.1:4107', revoked: false },
    ]);
    expect(env.current).not.toBeNull();
    expect(env.current!.direct).toBe(true);
    expect(env.current!.scope).toBe('static');
    expect(env.historicalReleases).toEqual([]);

    // Summary also lists app-f-dual-entry once with both origins
    const summaryAppFMatches = summaryRun.stdout
      .split('\n')
      .filter((line) => line === '  - App: app-f-dual-entry');
    expect(summaryAppFMatches).toHaveLength(1);
    expect(summaryRun.stdout).toContain(
      'entries(2): http://127.0.0.1:4106[canonical], http://127.0.0.1:4107',
    );
  });
});
