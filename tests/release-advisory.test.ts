/**
 * Release advisory & forced-exit control-plane acceptance (W14 / Z2):
 *
 * Browser-free and database-free for the pure advisory model (SPEC
 * "变更声明与强制退出"): publisher declarations parse once from unknown JSON,
 * affected subjects are judged by artifact summary (release ids, export
 * names+versions, export interface versions), and lifecycle kinds carry
 * explicit effective times. The one catalog-backed test reuses the W11
 * fixture seam (migrated SQLite catalog registered via initHello, releases
 * fabricated as lock.json + verified artifacts); no HTTP server and no port
 * binding (origins in the 19610-19619 range are entry identifiers only).
 *
 * Invariants:
 *   1. The four lifecycle kinds (routine fix, security fix, deprecation and
 *      retirement, forced exit) are an explicit discriminated union. Every
 *      variant carries the affected-artifact selector, a normalized effective
 *      time and a nullable withdrawal record. Malformed declarations (wrong
 *      kind, empty identifiers, unparseable times, unknown selectors, empty
 *      match lists, a pre-attached withdrawal) fail closed with ContractError.
 *   2. Matching is by the actual composition: a subject (app, environment,
 *      serving releaseId, Wave 13 pageReleaseId binding, referenced exports)
 *      is affected only while the advisory is active and effective, and the
 *      match records which selector hit. Security fixes notify only: a
 *      publisher cannot push code into other apps by labeling it "security".
 *   3. Deprecation walks notify -> stop-new-references -> stop-running by its
 *      declared dates; forced exit blocks immediately or from its exit
 *      deadline. Only stop-running and block permit an enforced deactivation,
 *      and only for a subject the advisory actually affects.
 *   4. Withdrawal of a false positive removes the advisory from matching and
 *      from further enforcement, but never restores anything: deactivations
 *      already executed stay disabled until the separate explicit
 *      restoreDeactivation action flips their record. Records are kept.
 *   5. Coordination with the W11 catalog (listReleases/rollbackRelease) and
 *      the W13 page binding is by data model only: subjects built from listed
 *      releases and page release ids match like any other subject, and the
 *      advisory model never moves the release pointer — rolling back to a
 *      flagged release does not clear its forced exit (a rollback cannot
 *      bypass the advisory).
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

import { canonicalJson, ContractError, parseCompositionLock } from '../src/contracts/index.js';
import type { ArtifactRecord, CompositionLock } from '../src/contracts/index.js';
import {
  activateRelease,
  advisoryActionAt,
  advisorySubjectFromListedRelease,
  createAdvisoryStore,
  enforceDeactivation,
  findAffected,
  getReleaseStatus,
  initHello,
  listReleases,
  parseAdvisory,
  prepareActivation,
  publishAdvisory,
  restoreDeactivation,
  rollbackRelease,
  runMigrations,
  withdrawAdvisory,
} from '../src/control/index.js';
import type {
  AdvisoryMatch,
  AdvisoryStore,
  AdvisorySubject,
  DeactivationRecord,
  ReferencedExport,
} from '../src/control/index.js';

const APP_ID = 'w14-advisory';
const ENVIRONMENT = 'local';
const ORIGINS = ['http://127.0.0.1:19610', 'http://127.0.0.1:19611'];

const RELEASE_A = 'sha256:aaaa';
const RELEASE_B = 'sha256:bbbb';

const T_BEFORE = '2026-01-15T00:00:00.000Z';
const T_EFFECTIVE = '2026-02-01T00:00:00.000Z';
const T_STOP_NEW = '2026-03-01T00:00:00.000Z';
const T_STOP_RUN = '2026-04-01T00:00:00.000Z';
const T_EXIT_BY = '2026-05-01T00:00:00.000Z';
const T_AFTER_ALL = '2026-06-01T00:00:00.000Z';

interface AdvisoryFixture {
  root: string;
  dbPath: string;
  /** releaseId -> the workDir its lock.json and artifacts were written to. */
  workDirs: Map<string, string>;
}

function sha256Bytes(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function buildArtifactParts(label: string): Array<{ record: ArtifactRecord; bytes: Buffer }> {
  const indexHtml = Buffer.from(
    `<!doctype html><html lang="en"><body><main><h1>w14 ${label}</h1></main></body></html>\n`,
    'utf8',
  );
  const clientScript = Buffer.from(`export const w14Client = "client-${label}";\n`, 'utf8');
  const hostModule = Buffer.from('export default { services: {} };\n', 'utf8');
  const sources: Array<{ role: ArtifactRecord['role']; mediaType: string; bytes: Buffer }> = [
    { role: 'index-html', mediaType: 'text/html', bytes: indexHtml },
    { role: 'client-script', mediaType: 'text/javascript', bytes: clientScript },
    { role: 'host-module', mediaType: 'text/javascript', bytes: hostModule },
  ];
  return sources.map((source) => ({
    record: {
      role: source.role,
      digest: sha256Bytes(source.bytes),
      mediaType: source.mediaType,
      byteSize: source.bytes.byteLength,
    },
    bytes: source.bytes,
  }));
}

function buildLock(appId: string, domains: string[], parts: Array<{ record: ArtifactRecord }>): CompositionLock {
  return parseCompositionLock({
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: appId, environment: ENVIRONMENT, domains },
    plugins: [
      {
        id: 'w14-advisory-plugin',
        version: '0.1.0',
        source: { kind: 'local' },
        selectedExports: ['shell', 'client', 'host'],
      },
    ],
    hostInterfaceVersion: 1,
    artifacts: parts.map((part) => part.record),
  });
}

/** Fabricate one release as lock.json + artifacts/<hex> and register it through initHello. */
function registerRelease(fx: AdvisoryFixture, appId: string, domains: string[], label: string): string {
  const workDir = join(fx.root, `work-${appId}-${label}`);
  const artifactsDir = join(workDir, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  const parts = buildArtifactParts(`${appId}-${label}`);
  for (const part of parts) {
    writeFileSync(join(artifactsDir, part.record.digest.slice('sha256:'.length)), part.bytes);
  }
  const lock = buildLock(appId, domains, parts);
  writeFileSync(join(workDir, 'lock.json'), `${canonicalJson(lock)}\n`, 'utf8');
  const releaseId = initHello({ dbPath: fx.dbPath, workDir, allowedOrigins: domains }).releaseId;
  fx.workDirs.set(releaseId, workDir);
  return releaseId;
}

function makeFixture(): AdvisoryFixture {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-w14-advisory-'));
  const dbPath = join(root, 'catalog.sqlite');
  runMigrations(dbPath);
  return { root, dbPath, workDirs: new Map<string, string>() };
}

function cleanupFixture(fx: AdvisoryFixture): void {
  rmSync(fx.root, { recursive: true, force: true });
}

/** Activate a specific already-registered release through prepare + guarded CAS. */
function activate(fx: AdvisoryFixture, appId: string, releaseId: string): void {
  const workDir = fx.workDirs.get(releaseId);
  if (workDir === undefined) {
    throw new Error(`activate: no workDir was registered for release ${releaseId}`);
  }
  const prep = prepareActivation({
    dbPath: fx.dbPath,
    workDir,
    appId,
    environment: ENVIRONMENT,
    targetReleaseId: releaseId,
  });
  activateRelease({
    dbPath: fx.dbPath,
    workDir,
    appId,
    environment: ENVIRONMENT,
    targetReleaseId: prep.targetReleaseId,
    expectedReleaseGeneration: prep.expectedReleaseGeneration,
  });
}

function makeSubject(overrides?: Partial<AdvisorySubject>): AdvisorySubject {
  return {
    appId: APP_ID,
    environment: ENVIRONMENT,
    releaseId: RELEASE_A,
    pageReleaseId: null,
    referencedExports: [],
    ...overrides,
  };
}

function refExport(
  packageId: string,
  exportName: string,
  version: string,
  interfaceVersion: number | null,
): ReferencedExport {
  return { packageId, exportName, version, interfaceVersion };
}

function storeWith(...rawAdvisories: Array<Record<string, unknown>>): AdvisoryStore {
  let store = createAdvisoryStore();
  for (const raw of rawAdvisories) {
    store = publishAdvisory(store, raw);
  }
  return store;
}

function matchesFor(store: AdvisoryStore, subject: AdvisorySubject, now: string): AdvisoryMatch[] {
  return findAffected(store, { subject, now });
}

function matchSummaries(matches: AdvisoryMatch[]): Array<[string, string, string]> {
  return matches.map((match): [string, string, string] => [match.advisoryId, match.action, match.matchedVia]);
}

function lastEvent(record: DeactivationRecord): { kind: string; at: string } {
  const event = record.events.at(-1);
  if (event === undefined) throw new Error('deactivation record must keep at least one event');
  return { kind: event.kind, at: event.at };
}

function catchContractError(run: () => unknown): ContractError {
  let caught: unknown;
  try {
    run();
  } catch (err) {
    caught = err;
  }
  expect(caught, 'expected the call to throw').toBeInstanceOf(ContractError);
  return caught as ContractError;
}

function routineFixRaw(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    advisoryId: 'adv-routine-1',
    kind: 'routine-fix',
    declaredBy: 'acme-publisher',
    source: 'acme advisory feed',
    impact: 'low',
    affects: { selector: 'release-ids', releaseIds: [RELEASE_A] },
    effectiveAt: '2026-02-01T08:00:00+08:00',
    fixReleaseId: RELEASE_B,
    workaround: null,
    ...overrides,
  };
}

function securityFixRaw(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    advisoryId: 'adv-security-1',
    kind: 'security-fix',
    declaredBy: 'platform-security',
    source: 'incident report 2026-14',
    impact: 'high',
    affects: { selector: 'release-ids', releaseIds: [RELEASE_A] },
    effectiveAt: T_EFFECTIVE,
    fixReleaseId: null,
    workaround: 'disable the search integration until the patched release is verified',
    ...overrides,
  };
}

function deprecationRaw(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    advisoryId: 'adv-deprecation-1',
    kind: 'deprecation-retirement',
    declaredBy: 'acme-publisher',
    source: 'acme lifecycle page',
    impact: 'medium',
    affects: {
      selector: 'export-names',
      items: [{ packageId: 'acme/search', exportName: 'search', versions: ['1.2.0'] }],
    },
    effectiveAt: T_EFFECTIVE,
    stopNewReferencesAt: T_STOP_NEW,
    stopRunningAt: T_STOP_RUN,
    ...overrides,
  };
}

function forcedExitRaw(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    advisoryId: 'adv-exit-1',
    kind: 'forced-exit',
    declaredBy: 'platform-security',
    source: 'incident report 2026-14',
    impact: 'high',
    affects: { selector: 'release-ids', releaseIds: [RELEASE_A] },
    effectiveAt: T_EFFECTIVE,
    mode: 'immediate-block',
    ...overrides,
  };
}

test.describe('W14 advisory declaration parsing', () => {
  test('parses all four kinds from unknown JSON, normalizing times and defaulting nullable fields', () => {
    const routine = parseAdvisory(routineFixRaw());
    expect(routine.kind).toBe('routine-fix');
    expect(routine.advisoryId).toBe('adv-routine-1');
    expect(routine.effectiveAt).toBe(T_EFFECTIVE);
    expect(routine.withdrawal).toBeNull();
    if (routine.kind !== 'routine-fix') throw new Error('expected the routine-fix variant');
    expect(routine.fixReleaseId).toBe(RELEASE_B);
    expect(routine.workaround).toBeNull();

    const security = parseAdvisory(securityFixRaw());
    expect(security.kind).toBe('security-fix');
    if (security.kind !== 'security-fix') throw new Error('expected the security-fix variant');
    expect(security.workaround).toContain('disable the search integration');

    const deprecation = parseAdvisory(deprecationRaw({ stopNewReferencesAt: null, stopRunningAt: null }));
    expect(deprecation.kind).toBe('deprecation-retirement');
    if (deprecation.kind !== 'deprecation-retirement') throw new Error('expected the deprecation variant');
    expect(deprecation.stopNewReferencesAt).toBeNull();
    expect(deprecation.stopRunningAt).toBeNull();
    const scheduled = parseAdvisory(deprecationRaw());
    if (scheduled.kind !== 'deprecation-retirement') throw new Error('expected the deprecation variant');
    expect(scheduled.stopRunningAt).toBe(T_STOP_RUN);
    expect(scheduled.stopNewReferencesAt).toBe(T_STOP_NEW);

    const exit = parseAdvisory(forcedExitRaw());
    expect(exit.kind).toBe('forced-exit');
    if (exit.kind !== 'forced-exit') throw new Error('expected the forced-exit variant');
    expect(exit.mode).toBe('immediate-block');
    const deadline = parseAdvisory(forcedExitRaw({ mode: 'deadline', exitBy: '2026-05-01T02:00:00+02:00' }));
    if (deadline.kind !== 'forced-exit' || deadline.mode !== 'deadline') {
      throw new Error('expected the forced-exit deadline variant');
    }
    expect(deadline.exitBy).toBe(T_EXIT_BY);
  });

  test('fails closed on malformed declarations', () => {
    for (const [raw, messagePart] of [
      [routineFixRaw({ advisoryId: '' }), 'advisoryId'],
      [routineFixRaw({ kind: 'surprise-update' }), 'kind'],
      [routineFixRaw({ effectiveAt: 'not-a-time' }), 'effectiveAt'],
      [routineFixRaw({ declaredBy: 42 }), 'declaredBy'],
      [routineFixRaw({ affects: { selector: 'everything' } }), 'selector'],
      [routineFixRaw({ affects: { selector: 'release-ids', releaseIds: [] } }), 'releaseIds'],
      [routineFixRaw({ affects: { selector: 'release-ids', releaseIds: ['sha256:aa', 7] } }), 'releaseIds'],
      [
        routineFixRaw({
          affects: {
            selector: 'export-interface-versions',
            items: [{ packageId: 'acme/search', exportName: 'search', interfaceVersions: [Number.NaN] }],
          },
        }),
        'interfaceVersions',
      ],
      [deprecationRaw({ stopRunningAt: '2026-13-40' }), 'stopRunningAt'],
      [routineFixRaw({ withdrawal: { withdrawnAt: T_EFFECTIVE, reason: 'pre-withdrawn' } }), 'withdrawal'],
      [routineFixRaw({ canaryPercent: -0.01 }), 'canaryPercent'],
      [routineFixRaw({ canaryPercent: -1 }), 'canaryPercent'],
      [routineFixRaw({ canaryPercent: 100.01 }), 'canaryPercent'],
      [routineFixRaw({ canaryPercent: 101 }), 'canaryPercent'],
      [routineFixRaw({ canaryPercent: Number.NaN }), 'canaryPercent'],
      [routineFixRaw({ canaryPercent: Number.POSITIVE_INFINITY }), 'canaryPercent'],
      [routineFixRaw({ canaryPercent: Number.NEGATIVE_INFINITY }), 'canaryPercent'],
      [routineFixRaw({ canaryPercent: '50' }), 'canaryPercent'],
      ['just a string', 'advisory'],
      [null, 'advisory'],
    ] as Array<[Record<string, unknown>, string]>) {
      const err = catchContractError(() => parseAdvisory(raw));
      expect(err.message).toContain(messagePart);
    }
  });

  test('duplicate advisory ids fail closed and keep the first declaration intact', () => {
    const store = storeWith(routineFixRaw());
    const err = catchContractError(() => publishAdvisory(store, routineFixRaw({ impact: 'high' })));
    expect(err.message).toContain('already published');
    const kept = store.advisories.get('adv-routine-1');
    if (kept === undefined) throw new Error('expected the first declaration to be kept');
    expect(kept.impact).toBe('low');
  });

  test('canaryPercent accepts [0, 100] and normalizes -0 to 0', () => {
    expect(parseAdvisory(routineFixRaw({ canaryPercent: 0 })).canaryPercent).toBe(0);
    expect(Object.is(parseAdvisory(routineFixRaw({ canaryPercent: -0 })).canaryPercent, 0)).toBe(true);
    expect(parseAdvisory(routineFixRaw({ canaryPercent: 37.5 })).canaryPercent).toBe(37.5);
    expect(parseAdvisory(routineFixRaw({ canaryPercent: 100 })).canaryPercent).toBe(100);
  });
});

test.describe('W14 affected-subject matching', () => {
  test('release-id selector matches the serving release and the bound page release, not others', () => {
    const store = storeWith(routineFixRaw(), securityFixRaw());

    expect(matchSummaries(matchesFor(store, makeSubject(), T_EFFECTIVE))).toEqual([
      ['adv-routine-1', 'notify', 'release-id'],
      ['adv-security-1', 'notify', 'release-id'],
    ]);
    expect(matchSummaries(matchesFor(store, makeSubject({ releaseId: RELEASE_B }), T_EFFECTIVE))).toEqual([]);
    expect(
      matchSummaries(matchesFor(store, makeSubject({ releaseId: RELEASE_B, pageReleaseId: RELEASE_A }), T_EFFECTIVE)),
    ).toEqual([
      ['adv-routine-1', 'notify', 'page-release-id'],
      ['adv-security-1', 'notify', 'page-release-id'],
    ]);
  });

  test('export selectors match only the actual composition references', () => {
    const store = storeWith(deprecationRaw());
    const subject = makeSubject({
      releaseId: 'sha256:cccc',
      referencedExports: [
        refExport('acme/search', 'search', '1.2.0', 2),
        refExport('acme/theme', 'theme', '3.0.0', 1),
      ],
    });
    expect(matchSummaries(matchesFor(store, subject, T_EFFECTIVE))).toEqual([
      ['adv-deprecation-1', 'notify', 'export-name'],
    ]);

    expect(
      matchesFor(
        store,
        makeSubject({
          releaseId: 'sha256:cccc',
          referencedExports: [refExport('acme/search', 'search', '1.3.0', 2)],
        }),
        T_EFFECTIVE,
      ),
    ).toEqual([]);

    const interfaceStore = storeWith(
      deprecationRaw({
        advisoryId: 'adv-iface-1',
        affects: {
          selector: 'export-interface-versions',
          items: [{ packageId: 'acme/search', exportName: 'search', interfaceVersions: [2] }],
        },
      }),
    );
    expect(
      matchSummaries(
        matchesFor(
          interfaceStore,
          makeSubject({ releaseId: 'sha256:cccc', referencedExports: [refExport('acme/search', 'search', '1.2.0', 2)] }),
          T_EFFECTIVE,
        ),
      ),
    ).toEqual([['adv-iface-1', 'notify', 'export-interface-version']]);
    expect(
      matchesFor(
        interfaceStore,
        makeSubject({
          releaseId: 'sha256:cccc',
          referencedExports: [refExport('acme/search', 'search', '1.2.0', null)],
        }),
        T_EFFECTIVE,
      ),
    ).toEqual([]);
    expect(
      matchesFor(
        interfaceStore,
        makeSubject({
          releaseId: 'sha256:cccc',
          referencedExports: [refExport('acme/search', 'suggest', '1.2.0', 2)],
        }),
        T_EFFECTIVE,
      ),
    ).toEqual([]);
  });

  test('matching starts only at the effective time', () => {
    const store = storeWith(forcedExitRaw());
    expect(matchesFor(store, makeSubject(), T_BEFORE)).toEqual([]);
    expect(matchSummaries(matchesFor(store, makeSubject(), T_EFFECTIVE))).toEqual([['adv-exit-1', 'block', 'release-id']]);
  });

  test('deprecation walks notify, stop-new-references, stop-running; forced exit blocks by mode', () => {
    const deprecation = parseAdvisory(deprecationRaw());
    expect(advisoryActionAt(deprecation, T_BEFORE)).toBe('notify');
    expect(advisoryActionAt(deprecation, T_STOP_NEW)).toBe('stop-new-references');
    expect(advisoryActionAt(deprecation, T_STOP_RUN)).toBe('stop-running');
    expect(advisoryActionAt(deprecation, T_AFTER_ALL)).toBe('stop-running');

    const warnOnly = parseAdvisory(deprecationRaw({ stopNewReferencesAt: null, stopRunningAt: null }));
    expect(advisoryActionAt(warnOnly, T_AFTER_ALL)).toBe('notify');

    const exit = parseAdvisory(forcedExitRaw());
    expect(advisoryActionAt(exit, T_EFFECTIVE)).toBe('block');

    const deadline = parseAdvisory(forcedExitRaw({ mode: 'deadline', exitBy: T_EXIT_BY }));
    expect(advisoryActionAt(deadline, T_EFFECTIVE)).toBe('notify');
    expect(advisoryActionAt(deadline, T_EXIT_BY)).toBe('block');

    expect(advisoryActionAt(parseAdvisory(routineFixRaw()), T_AFTER_ALL)).toBe('notify');
    expect(advisoryActionAt(parseAdvisory(securityFixRaw()), T_AFTER_ALL)).toBe('notify');
  });

  test('withdrawn advisories stop matching, keep their withdrawal record, and cannot be withdrawn twice', () => {
    const store = storeWith(routineFixRaw());
    expect(matchesFor(store, makeSubject(), T_EFFECTIVE)).toHaveLength(1);

    const withdrawnStore = withdrawAdvisory(store, {
      advisoryId: 'adv-routine-1',
      reason: 'false positive: digest scope covered the wrong release',
      withdrawnAt: T_STOP_NEW,
    });
    expect(matchesFor(withdrawnStore, makeSubject(), T_STOP_NEW)).toEqual([]);
    const record = withdrawnStore.advisories.get('adv-routine-1');
    if (record === undefined) throw new Error('expected the withdrawn advisory record to be kept');
    expect(record.withdrawal).toEqual({
      withdrawnAt: T_STOP_NEW,
      reason: 'false positive: digest scope covered the wrong release',
    });
    expect(store.advisories.get('adv-routine-1')?.withdrawal).toBeNull();

    expect(() =>
      withdrawAdvisory(withdrawnStore, { advisoryId: 'adv-routine-1', reason: 'again', withdrawnAt: T_STOP_RUN }),
    ).toThrow(/already withdrawn/);
    expect(() =>
      withdrawAdvisory(store, { advisoryId: 'adv-unknown', reason: 'nope', withdrawnAt: T_STOP_RUN }),
    ).toThrow(/not published/);
    expect(() =>
      withdrawAdvisory(store, { advisoryId: 'adv-routine-1', reason: '   ', withdrawnAt: T_STOP_RUN }),
    ).toThrow('reason');
  });
});

test.describe('W14 enforced deactivation versus withdrawal', () => {
  test('only stop-running and block permit deactivation; notify and stop-new-references refuse', () => {
    const store = storeWith(deprecationRaw(), forcedExitRaw());
    const subject = makeSubject({
      releaseId: 'sha256:cccc',
      referencedExports: [refExport('acme/search', 'search', '1.2.0', 2)],
    });

    for (const now of [T_BEFORE, T_EFFECTIVE, T_STOP_NEW]) {
      const err = catchContractError(() =>
        enforceDeactivation(store, { advisoryId: 'adv-deprecation-1', subject, now, scope: 'export', exportRef: { packageId: 'acme/search', exportName: 'search' } }),
      );
      expect(err.message).toContain('does not permit deactivation');
    }

    const retired = enforceDeactivation(store, {
      advisoryId: 'adv-deprecation-1',
      subject,
      now: T_STOP_RUN,
      scope: 'export',
      exportRef: { packageId: 'acme/search', exportName: 'search' },
    });
    expect(retired.status).toBe('deactivated');
    const retiredRecord = retired.store.deactivations.get(retired.deactivationId);
    if (retiredRecord === undefined) throw new Error('expected a deactivation record');
    expect(retiredRecord.target).toEqual({
      scope: 'export',
      appId: APP_ID,
      environment: ENVIRONMENT,
      packageId: 'acme/search',
      exportName: 'search',
    });
    expect(lastEvent(retiredRecord)).toEqual({ kind: 'disabled', at: T_STOP_RUN });

    const blocked = enforceDeactivation(store, {
      advisoryId: 'adv-exit-1',
      subject: makeSubject(),
      now: T_EFFECTIVE,
      scope: 'release',
    });
    expect(blocked.status).toBe('deactivated');
    const blockedRecord = blocked.store.deactivations.get(blocked.deactivationId);
    if (blockedRecord === undefined) throw new Error('expected a deactivation record');
    expect(blockedRecord.target).toEqual({
      scope: 'release',
      appId: APP_ID,
      environment: ENVIRONMENT,
      releaseId: RELEASE_A,
    });
  });

  test('enforcement verifies the advisory state and the actual impact before disabling', () => {
    const store = storeWith(forcedExitRaw());

    expect(() =>
      enforceDeactivation(store, {
        advisoryId: 'adv-unknown',
        subject: makeSubject(),
        now: T_EFFECTIVE,
        scope: 'release',
      }),
    ).toThrow(/not published/);

    expect(() =>
      enforceDeactivation(store, {
        advisoryId: 'adv-exit-1',
        subject: makeSubject({ releaseId: RELEASE_B }),
        now: T_EFFECTIVE,
        scope: 'release',
      }),
    ).toThrow(/not affected/);

    expect(() =>
      enforceDeactivation(store, {
        advisoryId: 'adv-exit-1',
        subject: makeSubject(),
        now: T_BEFORE,
        scope: 'release',
      }),
    ).toThrow(/not effective/);

    const withdrawn = withdrawAdvisory(store, { advisoryId: 'adv-exit-1', reason: 'false positive', withdrawnAt: T_STOP_NEW });
    expect(() =>
      enforceDeactivation(withdrawn, {
        advisoryId: 'adv-exit-1',
        subject: makeSubject(),
        now: T_AFTER_ALL,
        scope: 'release',
      }),
    ).toThrow(/withdrawn/);
  });

  test('export-scope enforcement only disables exports the subject actually references', () => {
    const store = storeWith(forcedExitRaw());
    const subject = makeSubject({ referencedExports: [refExport('acme/search', 'search', '1.2.0', 2)] });

    expect(() =>
      enforceDeactivation(store, {
        advisoryId: 'adv-exit-1',
        subject,
        now: T_EFFECTIVE,
        scope: 'export',
      }),
    ).toThrow('exportRef');

    expect(() =>
      enforceDeactivation(store, {
        advisoryId: 'adv-exit-1',
        subject,
        now: T_EFFECTIVE,
        scope: 'export',
        exportRef: { packageId: 'acme/theme', exportName: 'theme' },
      }),
    ).toThrow(/not referenced/);

    const enforced = enforceDeactivation(store, {
      advisoryId: 'adv-exit-1',
      subject,
      now: T_EFFECTIVE,
      scope: 'export',
      exportRef: { packageId: 'acme/search', exportName: 'search' },
    });
    expect(enforced.status).toBe('deactivated');
  });

  test('repeating enforcement is idempotent, withdrawal restores nothing, explicit restore flips one record', () => {
    const store = storeWith(forcedExitRaw({ advisoryId: 'adv-exit-1' }), forcedExitRaw({ advisoryId: 'adv-exit-2' }));
    const subject = makeSubject();
    const first = enforceDeactivation(store, {
      advisoryId: 'adv-exit-1',
      subject,
      now: T_EFFECTIVE,
      scope: 'release',
    });
    expect(first.status).toBe('deactivated');

    const repeat = enforceDeactivation(first.store, {
      advisoryId: 'adv-exit-1',
      subject,
      now: T_STOP_NEW,
      scope: 'release',
    });
    expect(repeat.status).toBe('already-disabled');
    expect(repeat.deactivationId).toBe(first.deactivationId);

    const withdrawn = withdrawAdvisory(first.store, {
      advisoryId: 'adv-exit-1',
      reason: 'false positive: digest scope covered the wrong release',
      withdrawnAt: T_STOP_NEW,
    });
    expect(matchSummaries(matchesFor(withdrawn, subject, T_AFTER_ALL))).toEqual([['adv-exit-2', 'block', 'release-id']]);
    const stillDisabled = withdrawn.deactivations.get(first.deactivationId);
    if (stillDisabled === undefined) throw new Error('expected the deactivation record to be kept');
    expect(lastEvent(stillDisabled).kind).toBe('disabled');

    const restored = restoreDeactivation(withdrawn, { deactivationId: first.deactivationId, restoredAt: T_STOP_RUN });
    expect(restored.status).toBe('restored');
    const restoredRecord = restored.store.deactivations.get(first.deactivationId);
    if (restoredRecord === undefined) throw new Error('expected the restored record');
    expect(lastEvent(restoredRecord)).toEqual({ kind: 'restored', at: T_STOP_RUN });

    expect(() =>
      restoreDeactivation(restored.store, { deactivationId: first.deactivationId, restoredAt: T_AFTER_ALL }),
    ).toThrow(/already restored/);
    expect(() =>
      restoreDeactivation(withdrawn, { deactivationId: 'adv-exit-1::unknown', restoredAt: T_AFTER_ALL }),
    ).toThrow(/no deactivation/);
    expect(() =>
      enforceDeactivation(restored.store, { advisoryId: 'adv-exit-1', subject, now: T_AFTER_ALL, scope: 'release' }),
    ).toThrow(/withdrawn/);

    const other = enforceDeactivation(restored.store, {
      advisoryId: 'adv-exit-2',
      subject,
      now: T_AFTER_ALL,
      scope: 'release',
    });
    expect(other.status).toBe('deactivated');
    expect(other.deactivationId).not.toBe(first.deactivationId);
    const otherRecord = other.store.deactivations.get(other.deactivationId);
    if (otherRecord === undefined) throw new Error('expected the second advisory record');
    expect(otherRecord.events.map((event) => event.kind)).toEqual(['disabled']);
    expect(lastEvent(otherRecord).at).toBe(T_AFTER_ALL);
  });
});

test.describe('W14 advisory and catalog coordination', () => {
  test('a forced exit on an old release flags listed releases and page bindings and survives a rollback', () => {
    const fx = makeFixture();
    try {
      const r1 = registerRelease(fx, APP_ID, ORIGINS, 'r1');
      const r2 = registerRelease(fx, APP_ID, ORIGINS, 'r2');
      activate(fx, APP_ID, r2);

      const store = storeWith({
        advisoryId: 'adv-exit-old',
        kind: 'forced-exit',
        declaredBy: 'platform-security',
        source: 'incident report 2026-14',
        impact: 'high',
        affects: { selector: 'release-ids', releaseIds: [r1] },
        effectiveAt: T_EFFECTIVE,
        mode: 'immediate-block',
      });

      const list = listReleases({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT });
      const listedOld = list.releases.find((release) => release.releaseId === r1);
      if (listedOld === undefined) throw new Error('expected the flagged release in listReleases output');
      const listedSubject = advisorySubjectFromListedRelease({
        appId: list.appId,
        environment: list.environment,
        release: listedOld,
      });
      expect(matchSummaries(matchesFor(store, listedSubject, T_EFFECTIVE))).toEqual([
        ['adv-exit-old', 'block', 'release-id'],
      ]);

      expect(
        matchSummaries(
          matchesFor(store, makeSubject({ releaseId: r2, pageReleaseId: r1, referencedExports: [] }), T_EFFECTIVE),
        ),
      ).toEqual([['adv-exit-old', 'block', 'page-release-id']]);

      const rollback = rollbackRelease({
        dbPath: fx.dbPath,
        appId: APP_ID,
        environment: ENVIRONMENT,
        targetReleaseId: r1,
        expectedGeneration: 1,
      });
      expect(rollback).toMatchObject({ status: 'rolled-back', releaseId: r1 });
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r1,
        releaseGeneration: 2,
      });

      expect(matchesFor(store, makeSubject({ releaseId: r1, pageReleaseId: null }), T_EFFECTIVE)).toHaveLength(1);
      const enforced = enforceDeactivation(store, {
        advisoryId: 'adv-exit-old',
        subject: makeSubject({ releaseId: r1, pageReleaseId: null }),
        now: T_EFFECTIVE,
        scope: 'release',
      });
      expect(enforced.status).toBe('deactivated');
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r1,
        releaseGeneration: 2,
      });
    } finally {
      cleanupFixture(fx);
    }
  });

  test('nested structuredClone isolation and Object.getOwnPropertyNames pollution rejection', () => {
    const pollutedRoot = deprecationRaw({ advisoryId: 'adv-polluted-root' });
    Object.defineProperty(pollutedRoot, 'constructor', { value: { evil: true }, enumerable: false });
    expect(() => parseAdvisory(pollutedRoot)).toThrow(ContractError);

    const pollutedAffects = deprecationRaw({ advisoryId: 'adv-polluted-affects' });
    const affectsObj = pollutedAffects['affects'];
    if (typeof affectsObj === 'object' && affectsObj !== null) {
      Object.defineProperty(affectsObj, 'prototype', { value: { evil: true }, enumerable: false });
    }
    expect(() => parseAdvisory(pollutedAffects)).toThrow(ContractError);

    const baseStore = createAdvisoryStore();
    const s1 = publishAdvisory(baseStore, deprecationRaw({ advisoryId: 'adv-clone-1' }));
    const s2 = enforceDeactivation(s1, {
      advisoryId: 'adv-clone-1',
      subject: makeSubject({
        releaseId: RELEASE_A,
        referencedExports: [refExport('acme/search', 'search', '1.2.0', 1)],
      }),
      now: T_STOP_RUN,
      scope: 'export',
      exportRef: { packageId: 'acme/search', exportName: 'search' },
    });
    expect(s2.status).toBe('deactivated');

    // Mutate nested structures in s2.store and verify s1 remains isolated.
    const advInS2 = s2.store.advisories.get('adv-clone-1');
    expect(advInS2).toBeDefined();
    if (advInS2 && advInS2.affects.selector === 'export-names') {
      Reflect.set(advInS2.affects.items[0]!, 'exportName', 'mutated-export');
    }
    const advInS1 = s1.advisories.get('adv-clone-1');
    expect(advInS1).toBeDefined();
    if (advInS1 && advInS1.affects.selector === 'export-names') {
      expect(advInS1.affects.items[0]?.exportName).toBe('search');
    }

    // Also verify restoreDeactivation clones deactivation records without mutating s2.store.
    const s3 = restoreDeactivation(s2.store, {
      deactivationId: s2.deactivationId,
      restoredAt: T_STOP_NEW,
    });
    expect(s2.store.deactivations.get(s2.deactivationId)?.events).toHaveLength(1);
    expect(s3.store.deactivations.get(s2.deactivationId)?.events).toHaveLength(2);
  });
});
