// Export impact CLI: orchestrates Z171 catalog read and Z172 impact classification
// for a single published package export and emits deterministic JSON or a human summary.
//
// Usage:
//   pnpm exec tsx scripts/export-impact.ts --db <catalog.sqlite> --package <id> --version <version> --export <name> [--json|--summary]
//
// Exit codes:
//   0 = ok (including registered exports with zero impacted apps)
//   2 = CLI usage error (missing/unknown/duplicate arguments)
//   3 = db-missing
//   4 = db-incompatible
//   5 = not-registered (registration missing)
//   1 = unexpected runtime failure

export type ExportImpactStatus = 'ok' | 'db-missing' | 'db-incompatible' | 'not-registered';

export type OutputFormat = 'json' | 'summary';

export type NotImpactedReason =
  | 'selects-other-export-of-same-package'
  | 'service-caller-only'
  | 'no-reference'
  | (string & {});

export interface ExportImpactQuery {
  dbPath: string;
  packageId: string;
  version: string;
  exportName: string;
}

export interface ExportRegistration {
  sourceKind?: string;
  packageId?: string;
  version?: string;
  packageVersion?: string;
  exportName?: string;
  exportKind?: string;
  interfaceVersion?: number | null;
  artifactDigest?: string;
  mediaType?: string;
  byteSize?: number;
  providerAppId?: string | null;
  revoked: boolean;
  createdAt?: string;
  otherRegisteredVersions?: OtherRegisteredVersionRef[];
  [key: string]: unknown;
}

export type ImpactEntryRef =
  | string
  | {
      origin?: string;
      revoked?: boolean;
      isCanonical?: boolean;
      [key: string]: unknown;
    };

export interface ImpactCurrentRelease {
  releaseId: string;
  releaseRevoked: boolean;
  entryRevoked: boolean;
  direct: boolean;
  scope: string;
  dependencyKind: string;
  [key: string]: unknown;
}

export type ImpactHistoricalRelease =
  | string
  | {
      releaseId?: string;
      releaseRevoked?: boolean;
      revoked?: boolean;
      direct?: boolean;
      scope?: string;
      dependencyKind?: string;
      [key: string]: unknown;
    };

export interface ImpactedEnvironment {
  environment: string;
  entries: ImpactEntryRef[];
  current: ImpactCurrentRelease | null;
  historicalReleases: ImpactHistoricalRelease[];
  [key: string]: unknown;
}

export interface ImpactedApp {
  appId: string;
  environments: ImpactedEnvironment[];
  [key: string]: unknown;
}

export interface NotImpactedItem {
  appId?: string;
  environment?: string;
  reason: NotImpactedReason;
  detail?: string;
  [key: string]: unknown;
}

export type UnprovableItem =
  | string
  | {
      scope?: string;
      appId?: string;
      environment?: string;
      releaseId?: string;
      reason?: string;
      message?: string;
      detail?: string;
      [key: string]: unknown;
    };

export type OtherRegisteredVersionRef =
  | string
  | {
      packageVersion?: string;
      version?: string;
      [key: string]: unknown;
    };

export interface ExportImpactReadInput extends ExportImpactQuery {
  packageVersion: string;
}

export interface ExportImpactReadResult {
  status: ExportImpactStatus;
  query?: Partial<ExportImpactQuery> & Record<string, unknown>;
  registration?: ExportRegistration | null;
  otherRegisteredVersions?: OtherRegisteredVersionRef[];
  notes?: string[];
  unprovable?: UnprovableItem[];
  reason?: string;
  message?: string;
  error?: string;
  [key: string]: unknown;
}

export interface ExportImpactClassifyResult {
  status?: ExportImpactStatus;
  query?: Partial<ExportImpactQuery> & Record<string, unknown>;
  registration?: ExportRegistration | null;
  impactedApps?: ImpactedApp[];
  notImpacted?: NotImpactedItem[];
  otherRegisteredVersions?: OtherRegisteredVersionRef[];
  notes?: string[];
  unprovable?: UnprovableItem[];
  reason?: string;
  message?: string;
  error?: string;
  [key: string]: unknown;
}

export interface ExportImpactReport {
  query: ExportImpactQuery;
  status: ExportImpactStatus;
  registration: ExportRegistration | null;
  impactedApps: ImpactedApp[];
  notImpacted: NotImpactedItem[];
  notes: string[];
  unprovable: UnprovableItem[];
}

type ReadFn = (input: ExportImpactReadInput) => ExportImpactReadResult | Promise<ExportImpactReadResult>;
type ClassifyFn = (
  readResult: ExportImpactReadResult,
  input?: ExportImpactReadInput,
) => ExportImpactClassifyResult | Promise<ExportImpactClassifyResult>;

interface ParsedCliArgs {
  query: ExportImpactQuery;
  format: OutputFormat;
  formatWarning: string | null;
}

const VALID_STATUSES = new Set<string>(['ok', 'db-missing', 'db-incompatible', 'not-registered']);

const EXIT_CODES: Record<ExportImpactStatus, number> = {
  ok: 0,
  'db-missing': 3,
  'db-incompatible': 4,
  'not-registered': 5,
};

const KNOWN_NOT_IMPACTED_REASONS = [
  'selects-other-export-of-same-package',
  'service-caller-only',
  'no-reference',
] as const;

const READ_MODULE_SPECIFIER: string = '../src/control/export-impact/read.js';
const CLASSIFY_MODULE_SPECIFIER: string = '../src/control/export-impact/classify.js';

const READ_EXPORT_CANDIDATES = [
  'readExportImpact',
  'readExportImpactCatalog',
  'readExportImpactSnapshot',
  'readExportImpactData',
  'readCatalog',
  'read',
  'default',
] as const;

const CLASSIFY_EXPORT_CANDIDATES = [
  'classifyExportImpact',
  'classifyImpact',
  'classify',
  'default',
] as const;

const TOP_LEVEL_KEY_ORDER = [
  'query',
  'status',
  'registration',
  'impactedApps',
  'notImpacted',
  'notes',
  'unprovable',
] as const;

const QUERY_KEY_ORDER = ['dbPath', 'packageId', 'version', 'exportName'] as const;
const REGISTRATION_KEY_ORDER = [
  'sourceKind',
  'packageId',
  'version',
  'packageVersion',
  'exportName',
  'exportKind',
  'interfaceVersion',
  'artifactDigest',
  'mediaType',
  'byteSize',
  'providerAppId',
  'revoked',
  'createdAt',
  'otherRegisteredVersions',
] as const;
const IMPACTED_APP_KEY_ORDER = ['appId', 'environments'] as const;
const IMPACTED_ENV_KEY_ORDER = ['environment', 'entries', 'current', 'historicalReleases'] as const;
const CURRENT_RELEASE_KEY_ORDER = [
  'releaseId',
  'releaseRevoked',
  'entryRevoked',
  'direct',
  'scope',
  'dependencyKind',
] as const;
const NOT_IMPACTED_KEY_ORDER = ['appId', 'environment', 'reason', 'detail'] as const;

const SERVICE_CALLER_NOTE =
  '调用托管服务不计入装配影响（仅统计静态装配引用，托管服务调用方归类为 notImpacted: service-caller-only）。';

function usage(errorMessage?: string): never {
  if (errorMessage) {
    console.error(`export-impact: ${errorMessage}`);
  }
  console.error(
    'usage: pnpm exec tsx scripts/export-impact.ts --db <catalog.sqlite> --package <id> --version <version> --export <name> [--json|--summary]',
  );
  process.exit(2);
}

function parseArgs(argv: string[]): ParsedCliArgs {
  let dbPath: string | undefined;
  let packageId: string | undefined;
  let version: string | undefined;
  let exportName: string | undefined;
  let sawJson = false;
  let sawSummary = false;

  const takeValue = (flag: string, current: string | undefined, index: number): { value: string; nextIndex: number } => {
    if (current !== undefined) {
      usage(`duplicate option ${flag}`);
    }
    const next = argv[index + 1];
    if (next === undefined || next.length === 0 || next.startsWith('--')) {
      usage(`missing value for ${flag}`);
    }
    return { value: next, nextIndex: index + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--db') {
      const taken = takeValue('--db', dbPath, i);
      dbPath = taken.value;
      i = taken.nextIndex;
    } else if (arg === '--package') {
      const taken = takeValue('--package', packageId, i);
      packageId = taken.value;
      i = taken.nextIndex;
    } else if (arg === '--version') {
      const taken = takeValue('--version', version, i);
      version = taken.value;
      i = taken.nextIndex;
    } else if (arg === '--export') {
      const taken = takeValue('--export', exportName, i);
      exportName = taken.value;
      i = taken.nextIndex;
    } else if (arg === '--json') {
      sawJson = true;
    } else if (arg === '--summary') {
      sawSummary = true;
    } else {
      usage(`unknown argument: ${arg}`);
    }
  }

  const missing: string[] = [];
  if (!dbPath) missing.push('--db');
  if (!packageId) missing.push('--package');
  if (!version) missing.push('--version');
  if (!exportName) missing.push('--export');
  if (missing.length > 0) {
    usage(`missing required option(s): ${missing.join(', ')}`);
  }

  let format: OutputFormat = 'json';
  let formatWarning: string | null = null;
  if (sawJson && sawSummary) {
    format = 'json';
    formatWarning = 'warning: both --json and --summary specified; --json takes precedence';
  } else if (sawSummary) {
    format = 'summary';
  }

  return {
    query: {
      dbPath: dbPath!,
      packageId: packageId!,
      version: version!,
      exportName: exportName!,
    },
    format,
    formatWarning,
  };
}

const FORBIDDEN_OWN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OWN_KEYS.has(key)) return false;
  }
  return true;
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function orderObjectKeys(value: unknown, preferredOrder?: readonly string[]): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => orderObjectKeys(item));
  }
  if (!isPlainObject(value)) {
    return value;
  }

  const preferredSet = new Set<string>(preferredOrder ?? []);
  const ordered: Record<string, unknown> = {};

  if (preferredOrder) {
    for (const key of preferredOrder) {
      if (Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined) {
        ordered[key] = orderObjectKeys(value[key]);
      }
    }
  }

  const remainingKeys = Object.keys(value)
    .filter((key) => !preferredSet.has(key) && value[key] !== undefined)
    .sort(compareStrings);

  for (const key of remainingKeys) {
    ordered[key] = orderObjectKeys(value[key]);
  }

  return ordered;
}

function normalizeImpactedEnvironment(env: ImpactedEnvironment): Record<string, unknown> {
  const ordered: Record<string, unknown> = {};
  const record = env as Record<string, unknown>;
  const preferredSet = new Set<string>(IMPACTED_ENV_KEY_ORDER);

  for (const key of IMPACTED_ENV_KEY_ORDER) {
    if (!Object.prototype.hasOwnProperty.call(record, key) || record[key] === undefined) continue;
    if (key === 'current') {
      ordered[key] = isPlainObject(record[key])
        ? orderObjectKeys(record[key], CURRENT_RELEASE_KEY_ORDER)
        : record[key];
    } else {
      ordered[key] = orderObjectKeys(record[key]);
    }
  }

  const remainingKeys = Object.keys(record)
    .filter((key) => !preferredSet.has(key) && record[key] !== undefined)
    .sort(compareStrings);
  for (const key of remainingKeys) {
    ordered[key] = orderObjectKeys(record[key]);
  }
  return ordered;
}

function normalizeImpactedApp(app: ImpactedApp): Record<string, unknown> {
  const ordered: Record<string, unknown> = {};
  const record = app as Record<string, unknown>;
  const preferredSet = new Set<string>(IMPACTED_APP_KEY_ORDER);

  for (const key of IMPACTED_APP_KEY_ORDER) {
    if (!Object.prototype.hasOwnProperty.call(record, key) || record[key] === undefined) continue;
    if (key === 'environments') {
      ordered[key] = Array.isArray(app.environments)
        ? app.environments.map((env) => normalizeImpactedEnvironment(env))
        : [];
    } else {
      ordered[key] = orderObjectKeys(record[key]);
    }
  }

  const remainingKeys = Object.keys(record)
    .filter((key) => !preferredSet.has(key) && record[key] !== undefined)
    .sort(compareStrings);
  for (const key of remainingKeys) {
    ordered[key] = orderObjectKeys(record[key]);
  }
  return ordered;
}

function formatJsonReport(report: ExportImpactReport): string {
  const fieldValues: Record<(typeof TOP_LEVEL_KEY_ORDER)[number], unknown> = {
    query: orderObjectKeys(report.query, QUERY_KEY_ORDER),
    status: report.status,
    registration: report.registration === null ? null : orderObjectKeys(report.registration, REGISTRATION_KEY_ORDER),
    impactedApps: report.impactedApps.map((app) => normalizeImpactedApp(app)),
    notImpacted: report.notImpacted.map((item) => orderObjectKeys(item, NOT_IMPACTED_KEY_ORDER)),
    notes: [...report.notes],
    unprovable: report.unprovable.map((item) => orderObjectKeys(item)),
  };

  const orderedRoot: Record<string, unknown> = {};
  for (const key of TOP_LEVEL_KEY_ORDER) {
    orderedRoot[key] = fieldValues[key];
  }
  return `${JSON.stringify(orderedRoot, null, 2)}\n`;
}

function resolveModuleFn<T extends Function>(
  mod: unknown,
  specifier: string,
  candidates: readonly string[],
): T {
  if (typeof mod === 'function') {
    return mod as T;
  }
  if (mod !== null && typeof mod === 'object') {
    const record = mod as Record<string, unknown>;
    for (const name of candidates) {
      const candidate = record[name];
      if (typeof candidate === 'function') {
        return candidate as T;
      }
    }
    const keys = Object.keys(record).sort(compareStrings).join(', ') || '(none)';
    throw new Error(
      `module ${specifier} does not export any expected function (${candidates.join(', ')}); found exports: ${keys}`,
    );
  }
  throw new Error(`module ${specifier} resolved to non-object value (${typeof mod})`);
}

async function loadReadFn(): Promise<ReadFn> {
  const mod: unknown = await import(READ_MODULE_SPECIFIER);
  return resolveModuleFn<ReadFn>(mod, READ_MODULE_SPECIFIER, READ_EXPORT_CANDIDATES);
}

async function loadClassifyFn(): Promise<ClassifyFn> {
  const mod: unknown = await import(CLASSIFY_MODULE_SPECIFIER);
  return resolveModuleFn<ClassifyFn>(mod, CLASSIFY_MODULE_SPECIFIER, CLASSIFY_EXPORT_CANDIDATES);
}

function assertValidStatus(raw: unknown, sourceLabel: string): ExportImpactStatus {
  if (typeof raw !== 'string' || !VALID_STATUSES.has(raw)) {
    throw new Error(
      `${sourceLabel} returned invalid status ${JSON.stringify(raw)}; expected one of ok, db-missing, db-incompatible, not-registered`,
    );
  }
  return raw as ExportImpactStatus;
}

function singleLine(text: string): string {
  return text.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
}

function extractDetailMessage(source: { reason?: unknown; message?: unknown; error?: unknown } | undefined): string | null {
  if (!source) return null;
  for (const field of [source.reason, source.message, source.error]) {
    if (typeof field === 'string' && field.trim().length > 0) {
      return singleLine(field);
    }
  }
  return null;
}

function extractVersionFromRef(entry: unknown): string | null {
  if (typeof entry === 'string') {
    return entry.length > 0 ? entry : null;
  }
  if (entry !== null && typeof entry === 'object') {
    const record = entry as Record<string, unknown>;
    for (const key of ['packageVersion', 'version']) {
      const value = record[key];
      if (typeof value === 'string' && value.length > 0) {
        return value;
      }
    }
  }
  return null;
}

function collectOtherRegisteredVersions(
  readResult: ExportImpactReadResult,
  classifyResult: ExportImpactClassifyResult | undefined,
  registration: ExportRegistration | null,
  currentVersion: string,
): string[] {
  const seen = new Set<string>();
  const sources = [
    readResult.otherRegisteredVersions,
    classifyResult?.otherRegisteredVersions,
    registration?.otherRegisteredVersions,
  ];
  for (const list of sources) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const ver = extractVersionFromRef(entry);
      if (ver !== null && ver !== currentVersion) {
        seen.add(ver);
      }
    }
  }
  return [...seen].sort(compareStrings);
}

function unprovableDedupKey(item: UnprovableItem): string {
  if (typeof item === 'string') return `s:${item}`;
  return `o:${JSON.stringify(orderObjectKeys(item))}`;
}

function addUniqueUnprovable(target: UnprovableItem[], seen: Set<string>, item: UnprovableItem): void {
  const key = unprovableDedupKey(item);
  if (!seen.has(key)) {
    seen.add(key);
    target.push(item);
  }
}

function addUniqueNote(notes: string[], note: string): void {
  const trimmed = note.trim();
  if (trimmed.length === 0) return;
  if (!notes.includes(trimmed)) {
    notes.push(trimmed);
  }
}

function buildReport(
  query: ExportImpactQuery,
  readResult: ExportImpactReadResult,
  classifyResult: ExportImpactClassifyResult | undefined,
): { report: ExportImpactReport; detail: string | null } {
  const rawStatus = classifyResult?.status ?? readResult.status;
  let status = assertValidStatus(rawStatus, classifyResult?.status !== undefined ? 'classify' : 'read');

  const registration =
    classifyResult?.registration !== undefined ? classifyResult.registration : (readResult.registration ?? null);

  if (status === 'ok' && registration === null) {
    status = 'not-registered';
  }

  const impactedApps: ImpactedApp[] =
    status === 'ok' && Array.isArray(classifyResult?.impactedApps) ? classifyResult.impactedApps : [];
  const notImpacted: NotImpactedItem[] =
    status === 'ok' && Array.isArray(classifyResult?.notImpacted) ? classifyResult.notImpacted : [];

  const unprovable: UnprovableItem[] = [];
  const seenUnprovable = new Set<string>();
  if (Array.isArray(readResult.unprovable)) {
    for (const item of readResult.unprovable) {
      addUniqueUnprovable(unprovable, seenUnprovable, item);
    }
  }
  if (Array.isArray(classifyResult?.unprovable)) {
    for (const item of classifyResult.unprovable) {
      addUniqueUnprovable(unprovable, seenUnprovable, item);
    }
  }

  const notes: string[] = [];
  if (Array.isArray(readResult.notes)) {
    for (const note of readResult.notes) {
      if (typeof note === 'string') addUniqueNote(notes, note);
    }
  }
  if (Array.isArray(classifyResult?.notes)) {
    for (const note of classifyResult.notes) {
      if (typeof note === 'string') addUniqueNote(notes, note);
    }
  }

  const detail = extractDetailMessage(classifyResult) ?? extractDetailMessage(readResult);

  if (status !== 'ok' && detail !== null) {
    const alreadyExplained = notes.some((n) => n.includes(detail));
    if (!alreadyExplained) {
      addUniqueNote(notes, detail);
    }
  }

  const otherVersions = collectOtherRegisteredVersions(readResult, classifyResult, registration, query.version);
  if (otherVersions.length > 0) {
    const hasOtherVersionNote = notes.some(
      (n) =>
        (n.includes('同名不同版本') || n.includes('otherRegisteredVersions') || /other registered version/i.test(n)) &&
        otherVersions.every((v) => n.includes(v)),
    );
    if (!hasOtherVersionNote) {
      addUniqueNote(
        notes,
        `同名不同版本存在 (otherRegisteredVersions: ${otherVersions.join(', ')})，本次仅统计精确版本 ${query.packageId}@${query.version}#${query.exportName}。`,
      );
    }
  }

  if (status === 'ok') {
    const revokedCurrentTargets: string[] = [];
    for (const app of impactedApps) {
      if (!Array.isArray(app.environments)) continue;
      for (const env of app.environments) {
        if (env.current !== null && env.current !== undefined && env.current.releaseRevoked === true) {
          revokedCurrentTargets.push(`${app.appId}/${env.environment}@${env.current.releaseId}`);
        }
      }
    }
    if (revokedCurrentTargets.length > 0) {
      const hasRevokedCurrentNote = notes.some(
        (n) =>
          n.includes('当前指针指向已撤销发布') && revokedCurrentTargets.every((target) => n.includes(target)),
      );
      if (!hasRevokedCurrentNote) {
        addUniqueNote(notes, `当前指针指向已撤销发布: ${revokedCurrentTargets.join(', ')}。`);
      }
    }

    if (impactedApps.length === 0) {
      const hasZeroImpactNote = notes.some(
        (n) => n.includes('无人引用') || /no impacted app|no assembly reference/i.test(n),
      );
      if (!hasZeroImpactNote) {
        addUniqueNote(
          notes,
          `已登记但无人引用：目录中无任何 App 装配引用 ${query.packageId}@${query.version}#${query.exportName}。`,
        );
      }
    }

    const hasServiceCallerNote = notes.some((n) => n.includes('调用托管服务不计入装配影响'));
    if (!hasServiceCallerNote) {
      addUniqueNote(notes, SERVICE_CALLER_NOTE);
    }
  }

  const report: ExportImpactReport = {
    query: {
      dbPath: query.dbPath,
      packageId: query.packageId,
      version: query.version,
      exportName: query.exportName,
    },
    status,
    registration: status === 'ok' ? registration : null,
    impactedApps,
    notImpacted,
    notes,
    unprovable,
  };

  return { report, detail };
}

function formatEntryRef(entry: ImpactEntryRef): string {
  if (typeof entry === 'string') return entry;
  const origin = typeof entry.origin === 'string' ? entry.origin : JSON.stringify(orderObjectKeys(entry));
  const tags: string[] = [];
  if (entry.isCanonical === true) tags.push('canonical');
  if (entry.revoked === true) tags.push('REVOKED');
  return tags.length > 0 ? `${origin}[${tags.join(',')}]` : origin;
}

function formatHistoricalRef(item: ImpactHistoricalRelease): string {
  if (typeof item === 'string') return item;
  const id = typeof item.releaseId === 'string' ? item.releaseId : JSON.stringify(orderObjectKeys(item));
  const tags: string[] = [];
  if (item.releaseRevoked === true || item.revoked === true) tags.push('REVOKED');
  if (typeof item.direct === 'boolean') tags.push(item.direct ? 'direct' : 'transitive');
  if (typeof item.scope === 'string' && item.scope.length > 0) tags.push(`scope=${item.scope}`);
  if (typeof item.dependencyKind === 'string' && item.dependencyKind.length > 0) {
    tags.push(`kind=${item.dependencyKind}`);
  }
  return tags.length > 0 ? `${id}(${tags.join(',')})` : id;
}

function formatUnprovableItem(item: UnprovableItem): string {
  if (typeof item === 'string') return item;
  const parts: string[] = [];
  if (typeof item.scope === 'string') parts.push(`scope=${item.scope}`);
  if (typeof item.appId === 'string') parts.push(`app=${item.appId}`);
  if (typeof item.environment === 'string') parts.push(`env=${item.environment}`);
  if (typeof item.releaseId === 'string') parts.push(`release=${item.releaseId}`);
  const msg = item.reason ?? item.message ?? item.detail;
  if (typeof msg === 'string' && msg.length > 0) parts.push(msg);
  if (parts.length > 0) return parts.join(' | ');
  return JSON.stringify(orderObjectKeys(item));
}

function formatSummaryReport(report: ExportImpactReport): string {
  const lines: string[] = [];
  lines.push('Export Impact Summary');
  lines.push(`Query: ${report.query.packageId}@${report.query.version}#${report.query.exportName}`);
  lines.push(`Database: ${report.query.dbPath}`);
  lines.push(`Status: ${report.status}`);

  if (report.registration === null) {
    lines.push(`Registration: none (status=${report.status})`);
  } else {
    const reg = report.registration;
    const isRevoked = Boolean(reg.revoked);
    const meta: string[] = [isRevoked ? 'revoked=true [REVOKED]' : 'revoked=false [active]'];
    if (typeof reg.exportKind === 'string' && reg.exportKind.length > 0) {
      meta.push(`kind=${reg.exportKind}`);
    }
    if (typeof reg.sourceKind === 'string' && reg.sourceKind.length > 0) {
      meta.push(`source=${reg.sourceKind}`);
    }
    if (typeof reg.providerAppId === 'string' && reg.providerAppId.length > 0) {
      meta.push(`providerApp=${reg.providerAppId}`);
    }
    if (typeof reg.artifactDigest === 'string' && reg.artifactDigest.length > 0) {
      meta.push(`digest=${reg.artifactDigest}`);
    }
    lines.push(`Registration: registered | ${meta.join(' | ')}`);
  }

  let currentEnvCount = 0;
  let currentRevokedEnvCount = 0;
  let historicalEnvCount = 0;
  let historicalReleaseCount = 0;

  for (const app of report.impactedApps) {
    for (const env of app.environments) {
      if (env.current !== null) {
        currentEnvCount++;
        if (env.current.releaseRevoked) currentRevokedEnvCount++;
      }
      if (env.historicalReleases.length > 0) {
        historicalEnvCount++;
        historicalReleaseCount += env.historicalReleases.length;
      }
    }
  }

  lines.push(
    `Impacted Apps: ${report.impactedApps.length} (current-env=${currentEnvCount}, current-release-revoked=${currentRevokedEnvCount}, historical-env=${historicalEnvCount}, historical-releases=${historicalReleaseCount})`,
  );

  if (report.impactedApps.length === 0) {
    lines.push('  (none)');
  } else {
    for (const app of report.impactedApps) {
      lines.push(`  - App: ${app.appId}`);
      for (const env of app.environments) {
        const entriesText =
          env.entries.length > 0 ? env.entries.map(formatEntryRef).join(', ') : '(none)';
        lines.push(`      env=${env.environment} | entries(${env.entries.length}): ${entriesText}`);
        if (env.current !== null) {
          const cur = env.current;
          lines.push(
            `        current: release=${cur.releaseId} | releaseRevoked=${cur.releaseRevoked} | entryRevoked=${cur.entryRevoked} | direct=${cur.direct} | scope=${cur.scope} | dependencyKind=${cur.dependencyKind}`,
          );
        } else {
          lines.push('        current: (none)');
        }
        if (env.historicalReleases.length > 0) {
          const histText = env.historicalReleases.map(formatHistoricalRef).join(', ');
          lines.push(`        historical(${env.historicalReleases.length}): ${histText}`);
        } else {
          lines.push('        historical(0): (none)');
        }
      }
    }
  }

  const reasonCounts = new Map<string, number>();
  for (const knownReason of KNOWN_NOT_IMPACTED_REASONS) {
    reasonCounts.set(knownReason, 0);
  }
  for (const item of report.notImpacted) {
    const reason = typeof item.reason === 'string' && item.reason.length > 0 ? item.reason : 'unknown';
    reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
  }

  lines.push(`Not Impacted: ${report.notImpacted.length}`);
  const extraReasons = [...reasonCounts.keys()]
    .filter((r) => !(KNOWN_NOT_IMPACTED_REASONS as readonly string[]).includes(r))
    .sort(compareStrings);
  for (const reason of [...KNOWN_NOT_IMPACTED_REASONS, ...extraReasons]) {
    lines.push(`  ${reason}: ${reasonCounts.get(reason) ?? 0}`);
  }

  lines.push(`Unprovable: ${report.unprovable.length}`);
  for (const item of report.unprovable) {
    lines.push(`  - ${formatUnprovableItem(item)}`);
  }

  lines.push(`Notes: ${report.notes.length}`);
  for (const note of report.notes) {
    lines.push(`  - ${note}`);
  }

  return `${lines.join('\n')}\n`;
}

function formatStatusStderrReason(
  status: Exclude<ExportImpactStatus, 'ok'>,
  query: ExportImpactQuery,
  detail: string | null,
): string {
  const suffix = detail ? `: ${detail}` : '';
  if (status === 'db-missing') {
    return singleLine(`export-impact: database missing (${query.dbPath})${suffix}`);
  }
  if (status === 'db-incompatible') {
    return singleLine(`export-impact: database incompatible (${query.dbPath})${suffix}`);
  }
  return singleLine(
    `export-impact: export not registered (${query.packageId}@${query.version}#${query.exportName})${suffix}`,
  );
}

async function main(): Promise<void> {
  const { query, format, formatWarning } = parseArgs(process.argv.slice(2));

  if (formatWarning !== null) {
    console.error(formatWarning);
  }

  const readInput: ExportImpactReadInput = {
    dbPath: query.dbPath,
    packageId: query.packageId,
    version: query.version,
    packageVersion: query.version,
    exportName: query.exportName,
  };

  const readFn = await loadReadFn();
  const readResult = await readFn(readInput);

  if (readResult === null || typeof readResult !== 'object') {
    throw new Error(`read module returned non-object result (${typeof readResult})`);
  }

  const readStatus = assertValidStatus(readResult.status, 'read');
  let classifyResult: ExportImpactClassifyResult | undefined;

  if (readStatus === 'ok' && readResult.registration != null) {
    const classifyFn = await loadClassifyFn();
    classifyResult =
      classifyFn.length >= 2 ? await classifyFn(readResult, readInput) : await classifyFn(readResult);
    if (classifyResult === null || typeof classifyResult !== 'object') {
      throw new Error(`classify module returned non-object result (${typeof classifyResult})`);
    }
  }

  const { report, detail } = buildReport(query, readResult, classifyResult);

  const output = format === 'json' ? formatJsonReport(report) : formatSummaryReport(report);
  process.stdout.write(output, 'utf8');

  if (report.status !== 'ok') {
    console.error(formatStatusStderrReason(report.status, query, detail));
  }

  process.exitCode = EXIT_CODES[report.status];
}

main().catch((err: unknown) => {
  console.error(`export-impact failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
