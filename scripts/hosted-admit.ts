#!/usr/bin/env node
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseSafeJson } from './safe-json.mjs';
import { Miniflare } from 'miniflare';
import type { D1DatabaseLike, D1PreparedStatementLike } from '../src/runtime/d1-catalog.js';
import { isCanonicalBareHttpOrigin } from '../src/runtime/catalog-contract.js';
import type { R2BucketLike, R2ObjectBodyLike, R2PutOptionsLike } from '../src/runtime/r2-artifacts.js';
import {
  admitHostedCandidateToD1AndR2,
  revokeHostedEntryInD1,
  revokeHostedReleaseInD1,
  rollbackHostedReleaseInD1,
} from '../src/control/store-publish/hosted-admission.js';
import { loadHostedCandidateWorkDir } from '../src/control/store-publish/hosted-workdir-loader.js';
import type { HostedCandidateWorkDirScope, LoadedHostedCandidate } from '../src/control/store-publish/hosted-workdir-loader.js';
import { ReleaseGenerationConflict, StorePublishError } from '../src/control/store-publish/types.js';

const SHA256_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const CONTROL_CHARACTER_PATTERN = /[\x00-\x1f\x7f]/;
const LOCAL_PORT = 19940;
const COMPATIBILITY_DATE = '2026-07-12';
const LOCAL_WORKER_SCRIPT = 'export default { fetch() { return new Response(null, { status: 204 }); } };';
type HostedAdmitCommandName = 'verify' | 'admit' | 'rollback' | 'revoke' | 'status';

export interface HostedAdmitConfig extends HostedCandidateWorkDirScope {
  readonly publisher: string;
}

export type HostedAdmitCommand =
  | { readonly kind: 'verify'; readonly workDir: string; readonly configPath: string }
  | {
      readonly kind: 'admit';
      readonly workDir: string;
      readonly configPath: string;
      readonly operationId: string;
      readonly expectedGeneration: number;
      readonly localPersist: string;
    }
  | {
      readonly kind: 'rollback';
      readonly configPath: string;
      readonly operationId: string;
      readonly targetReleaseId: string;
      readonly expectedGeneration: number;
      readonly localPersist: string;
    }
  | {
      readonly kind: 'revoke';
      readonly configPath: string;
      readonly targetKind: 'entry' | 'release';
      readonly target: string;
      readonly localPersist: string;
    }
  | {
      readonly kind: 'status';
      readonly configPath: string;
      readonly localPersist: string;
    };

export type HostedAdmitReceipt =
  | {
      readonly ok: true;
      readonly releaseId: string;
      readonly artifactCount: number;
      readonly origins: readonly string[];
    }
  | {
      readonly ok: true;
      readonly duplicate: boolean;
      readonly generation: number;
      readonly releaseId: string;
    }
  | {
      readonly ok: true;
      readonly operationId: string;
      readonly status: 'rolled-back' | 'already-at-target';
      readonly generation: number;
      readonly releaseId: string;
    }
  | {
      readonly ok: true;
      readonly kind: 'entry';
      readonly revoked: boolean;
      readonly bindingGeneration: number;
      readonly target: string;
    }
  | {
      readonly ok: true;
      readonly kind: 'release';
      readonly revoked: boolean;
      readonly releaseId: string;
    }
  | {
      readonly ok: true;
      readonly appId: string;
      readonly environment: string;
      readonly activeReleaseId: string | null;
      readonly releaseGeneration: number;
      readonly entries: readonly { readonly origin: string; readonly revoked: boolean }[];
      readonly releases: readonly { readonly releaseId: string; readonly revoked: boolean }[];
    };

export interface HostedAdmitCliResult {
  readonly exitCode: 0 | 1;
  readonly output: string;
}

class HostedAdmitCliFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HostedAdmitCliFailure';
  }
}

function failArguments(message: string): never {
  throw new HostedAdmitCliFailure('invalid-arguments', message);
}

function failConfig(): never {
  throw new HostedAdmitCliFailure('invalid-config', 'Configuration is invalid.');
}

function failCandidate(): never {
  throw new HostedAdmitCliFailure('candidate-invalid', 'Candidate verification failed.');
}

function failOperation(): never {
  throw new HostedAdmitCliFailure('operation-failed', 'Hosted catalog operation failed.');
}

function isCommandName(value: string | undefined): value is HostedAdmitCommandName {
  return value === 'verify' || value === 'admit' || value === 'rollback' || value === 'revoke' || value === 'status';
}

function allowedFlags(command: HostedAdmitCommandName): readonly string[] {
  switch (command) {
    case 'verify':
      return ['work-dir', 'config'];
    case 'admit':
      return ['work-dir', 'config', 'operation-id', 'expected-generation', 'local-persist'];
    case 'rollback':
      return ['config', 'operation-id', 'target-release', 'expected-generation', 'local-persist'];
    case 'revoke':
      return ['config', 'kind', 'target', 'local-persist'];
    case 'status':
      return ['config', 'local-persist'];
    default: {
      const exhaustive: never = command;
      return exhaustive;
    }
  }
}

function requiredFlag(values: ReadonlyMap<string, string>, name: string): string {
  const value = values.get(name);
  if (value === undefined) failArguments(`Missing --${name}.`);
  return value;
}

function parseNonEmptySingleLine(value: string, description: string): string {
  if (value.trim() === '' || CONTROL_CHARACTER_PATTERN.test(value)) {
    failArguments(`${description} must be a non-empty single-line value.`);
  }
  return value;
}

function parseGeneration(value: string): number {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    failArguments('Expected generation must be a non-negative safe integer.');
  }
  const generation = Number(value);
  if (!Number.isSafeInteger(generation)) {
    failArguments('Expected generation must be a non-negative safe integer.');
  }
  return generation;
}

function parseDigest(value: string, description: string): string {
  if (!SHA256_DIGEST_PATTERN.test(value)) failArguments(`${description} must be a lowercase SHA-256 digest.`);
  return value;
}

function parseOrigin(value: string, description: string): string {
  if (!isCanonicalBareHttpOrigin(value)) failArguments(`${description} must be a canonical HTTP origin.`);
  return value;
}

export function parseHostedAdmitArgs(argv: readonly string[]): HostedAdmitCommand {
  const commandName = argv[0];
  if (!isCommandName(commandName)) failArguments('Expected verify, admit, rollback, revoke, or status.');

  const allowed = new Set(allowedFlags(commandName));
  const values = new Map<string, string>();
  for (let index = 1; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === undefined || !flag.startsWith('--') || flag.length < 3) {
      failArguments('Options must use named flags.');
    }
    const name = flag.slice(2);
    if (!allowed.has(name)) failArguments('Unknown option.');
    if (values.has(name)) failArguments('Duplicate option.');
    const value = argv[index + 1];
    if (value === undefined || value === '' || value.startsWith('--')) {
      failArguments(`Missing value for --${name}.`);
    }
    values.set(name, value);
    index += 1;
  }

  const configPath = parseNonEmptySingleLine(requiredFlag(values, 'config'), 'Config path');
  switch (commandName) {
    case 'verify':
      return {
        kind: 'verify',
        workDir: parseNonEmptySingleLine(requiredFlag(values, 'work-dir'), 'Work directory'),
        configPath,
      };
    case 'admit':
      return {
        kind: 'admit',
        workDir: parseNonEmptySingleLine(requiredFlag(values, 'work-dir'), 'Work directory'),
        configPath,
        operationId: parseNonEmptySingleLine(requiredFlag(values, 'operation-id'), 'Operation id'),
        expectedGeneration: parseGeneration(requiredFlag(values, 'expected-generation')),
        localPersist: parseNonEmptySingleLine(requiredFlag(values, 'local-persist'), 'Local persistence path'),
      };
    case 'rollback':
      return {
        kind: 'rollback',
        configPath,
        operationId: parseNonEmptySingleLine(requiredFlag(values, 'operation-id'), 'Operation id'),
        targetReleaseId: parseDigest(requiredFlag(values, 'target-release'), 'Target release'),
        expectedGeneration: parseGeneration(requiredFlag(values, 'expected-generation')),
        localPersist: parseNonEmptySingleLine(requiredFlag(values, 'local-persist'), 'Local persistence path'),
      };
    case 'revoke': {
      const targetKind = requiredFlag(values, 'kind');
      if (targetKind !== 'entry' && targetKind !== 'release') {
        failArguments('Revoke kind must be entry or release.');
      }
      const target = parseNonEmptySingleLine(requiredFlag(values, 'target'), 'Revoke target');
      return {
        kind: 'revoke',
        configPath,
        targetKind,
        target: targetKind === 'entry' ? parseOrigin(target, 'Entry target') : parseDigest(target, 'Release target'),
        localPersist: parseNonEmptySingleLine(requiredFlag(values, 'local-persist'), 'Local persistence path'),
      };
    }
    case 'status':
      return {
        kind: 'status',
        configPath,
        localPersist: parseNonEmptySingleLine(requiredFlag(values, 'local-persist'), 'Local persistence path'),
      };
    default: {
      const exhaustive: never = commandName;
      return exhaustive;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readConfigString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.trim() === '' || CONTROL_CHARACTER_PATTERN.test(value)) failConfig();
  return value;
}

function readHostedAdmitConfig(configPath: string): HostedAdmitConfig {
  let rawText: string;
  try {
    rawText = readFileSync(configPath, 'utf8');
  } catch {
    return failConfig();
  }

  let parsed: unknown;
  try {
    parsed = parseSafeJson(rawText);
  } catch {
    return failConfig();
  }
  if (!isRecord(parsed)) failConfig();

  const allowedKeys = new Set([
    'appId',
    'environment',
    'allowedOrigins',
    'candidateReleaseId',
    'workRoot',
    'publisher',
  ]);
  if (Object.keys(parsed).some((key) => !allowedKeys.has(key))) failConfig();

  const originsValue = parsed['allowedOrigins'];
  if (!Array.isArray(originsValue) || originsValue.length === 0) failConfig();
  const allowedOrigins: string[] = [];
  const originSet = new Set<string>();
  for (const origin of originsValue) {
    if (typeof origin !== 'string' || !isCanonicalBareHttpOrigin(origin) || originSet.has(origin)) failConfig();
    originSet.add(origin);
    allowedOrigins.push(origin);
  }

  const candidateReleaseId = readConfigString(parsed, 'candidateReleaseId');
  if (!SHA256_DIGEST_PATTERN.test(candidateReleaseId)) failConfig();

  return {
    appId: readConfigString(parsed, 'appId'),
    environment: readConfigString(parsed, 'environment'),
    allowedOrigins,
    candidateReleaseId,
    workRoot: readConfigString(parsed, 'workRoot'),
    publisher: readConfigString(parsed, 'publisher'),
  };
}

function readCandidate(workDir: string, config: HostedAdmitConfig): LoadedHostedCandidate {
  try {
    return loadHostedCandidateWorkDir(workDir, config);
  } catch {
    return failCandidate();
  }
}

function requireFunction(record: Record<string, unknown>, key: string): (...args: unknown[]) => unknown {
  const value = record[key];
  if (typeof value !== 'function') throw new TypeError('Local binding method is unavailable.');
  return (...args: unknown[]): unknown => Reflect.apply(value, record, args);
}

function parseD1Database(value: unknown): D1DatabaseLike {
  if (!isRecord(value)) throw new TypeError('Local D1 binding is unavailable.');
  const rawDatabase = value;
  const rawPrepare = requireFunction(rawDatabase, 'prepare');
  const rawBatch = requireFunction(rawDatabase, 'batch');
  const rawExec = requireFunction(rawDatabase, 'exec');
  const backingStatements = new WeakMap<object, unknown>();

  function parseStatement(valueToParse: unknown): D1PreparedStatementLike {
    if (!isRecord(valueToParse)) throw new TypeError('Local D1 statement is invalid.');
    const rawStatement = valueToParse;
    const rawBind = requireFunction(rawStatement, 'bind');
    const rawFirst = requireFunction(rawStatement, 'first');
    const rawAll = requireFunction(rawStatement, 'all');
    const rawRun = requireFunction(rawStatement, 'run');
    const statement: D1PreparedStatementLike = {
      bind(...values: unknown[]): D1PreparedStatementLike {
        return parseStatement(Reflect.apply(rawBind, rawStatement, values));
      },
      async first(): Promise<Record<string, unknown> | null> {
        const result: unknown = await Reflect.apply(rawFirst, rawStatement, []);
        if (result === null) return null;
        if (!isRecord(result)) throw new TypeError('Local D1 row is invalid.');
        return result;
      },
      async all(): Promise<{ results: Array<Record<string, unknown>> }> {
        const result: unknown = await Reflect.apply(rawAll, rawStatement, []);
        if (!isRecord(result) || !Array.isArray(result['results'])) {
          throw new TypeError('Local D1 result set is invalid.');
        }
        const rows: Array<Record<string, unknown>> = [];
        for (const row of result['results']) {
          if (!isRecord(row)) throw new TypeError('Local D1 row is invalid.');
          rows.push(row);
        }
        return { results: rows };
      },
      async run(): Promise<{ meta: { changes: number } }> {
        const result: unknown = await Reflect.apply(rawRun, rawStatement, []);
        if (!isRecord(result) || !isRecord(result['meta']) || typeof result['meta']['changes'] !== 'number') {
          throw new TypeError('Local D1 mutation result is invalid.');
        }
        return { meta: { changes: result['meta']['changes'] } };
      },
    };
    backingStatements.set(statement, valueToParse);
    return statement;
  }

  return {
    prepare(query: string): D1PreparedStatementLike {
      return parseStatement(Reflect.apply(rawPrepare, rawDatabase, [query]));
    },
    async batch(statements: Array<D1PreparedStatementLike>): Promise<Array<{ meta: { changes: number } }>> {
      const rawStatements: unknown[] = [];
      for (const statement of statements) {
        const backing = backingStatements.get(statement);
        if (backing === undefined) throw new TypeError('Local D1 batch contains a foreign statement.');
        rawStatements.push(backing);
      }
      const result: unknown = await Reflect.apply(rawBatch, rawDatabase, [rawStatements]);
      if (!Array.isArray(result)) throw new TypeError('Local D1 batch result is invalid.');
      return result.map((entry: unknown) => {
        if (!isRecord(entry) || !isRecord(entry['meta']) || typeof entry['meta']['changes'] !== 'number') {
          throw new TypeError('Local D1 batch entry is invalid.');
        }
        return { meta: { changes: entry['meta']['changes'] } };
      });
    },
    async exec(query: string): Promise<unknown> {
      return await Reflect.apply(rawExec, rawDatabase, [query]);
    },
  };
}

function parseR2Bucket(value: unknown): R2BucketLike {
  if (!isRecord(value)) throw new TypeError('Local R2 binding is unavailable.');
  const rawBucket = value;
  const rawGet = requireFunction(rawBucket, 'get');
  const rawPut = requireFunction(rawBucket, 'put');
  const rawHead = requireFunction(rawBucket, 'head');
  return {
    async get(key: string): Promise<R2ObjectBodyLike | null> {
      const object: unknown = await Reflect.apply(rawGet, rawBucket, [key]);
      if (object === null) return null;
      if (!isRecord(object)) throw new TypeError('Local R2 object is invalid.');
      const arrayBuffer = requireFunction(object, 'arrayBuffer');
      return {
        async arrayBuffer(): Promise<ArrayBuffer> {
          const result: unknown = await Reflect.apply(arrayBuffer, object, []);
          if (!(result instanceof ArrayBuffer)) throw new TypeError('Local R2 body is invalid.');
          return result;
        },
      };
    },
    async put(key: string, bytes: Uint8Array, options?: R2PutOptionsLike): Promise<unknown> {
      return await Reflect.apply(rawPut, rawBucket, [key, bytes, options]);
    },
    async head(key: string): Promise<unknown | null> {
      const result: unknown = await Reflect.apply(rawHead, rawBucket, [key]);
      return result === null ? null : result;
    },
  };
}

function parseLocalBindings(value: unknown): { readonly db: D1DatabaseLike; readonly bucket: R2BucketLike } {
  if (!isRecord(value)) throw new TypeError('Local Miniflare bindings are invalid.');
  return {
    db: parseD1Database(value['CATALOG_DB']),
    bucket: parseR2Bucket(value['ARTIFACTS_BUCKET']),
  };
}

function createLocalMiniflare(localPersist: string): Miniflare {
  const persistenceRoot = resolve(localPersist);
  mkdirSync(persistenceRoot, { recursive: true });
  return new Miniflare({
    modules: true,
    script: LOCAL_WORKER_SCRIPT,
    compatibilityDate: COMPATIBILITY_DATE,
    host: '127.0.0.1',
    port: LOCAL_PORT,
    d1Databases: { CATALOG_DB: 'hosted-admit-catalog' },
    r2Buckets: { ARTIFACTS_BUCKET: 'hosted-admit-artifacts' },
    d1Persist: join(persistenceRoot, 'd1'),
    r2Persist: join(persistenceRoot, 'r2'),
  });
}

async function applyHostedCatalogMigration(db: D1DatabaseLike): Promise<void> {
  const scriptDirectory = dirname(fileURLToPath(import.meta.url));
  const migrationPath = resolve(scriptDirectory, '../db/d1/migrations/0001_hosted_catalog.sql');
  const migrationSql = readFileSync(migrationPath, 'utf8');
  const statements = migrationSql
    .replace(/^\s*--.*$/gm, '')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
  for (const statement of statements) await db.prepare(statement).run();
}

async function withLocalBindings<T>(
  localPersist: string,
  operation: (bindings: { readonly db: D1DatabaseLike; readonly bucket: R2BucketLike }) => Promise<T>,
): Promise<T> {
  const miniflare = createLocalMiniflare(localPersist);
  try {
    await miniflare.ready;
    const bindings = parseLocalBindings(await miniflare.getBindings());
    await applyHostedCatalogMigration(bindings.db);
    return await operation(bindings);
  } finally {
    await miniflare.dispose();
  }
}

function readStatusDigest(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value !== 'string' || !SHA256_DIGEST_PATTERN.test(value)) failOperation();
  return value;
}

function readStatusGeneration(row: Record<string, unknown>): number {
  const value = row['releaseGeneration'];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) failOperation();
  return value;
}

function readStatusRevoked(row: Record<string, unknown>): boolean {
  const value = row['revoked'];
  if (value === 0) return false;
  if (value === 1) return true;
  return failOperation();
}

async function readHostedCatalogStatus(
  db: D1DatabaseLike,
  appId: string,
  environment: string,
): Promise<Extract<HostedAdmitReceipt, { readonly releaseGeneration: number }>> {
  const environmentRow = await db
    .prepare(
      'SELECT active_release_id AS activeReleaseId, release_generation AS releaseGeneration FROM app_environments WHERE app_id = ? AND environment = ?',
    )
    .bind(appId, environment)
    .first();
  let activeReleaseId: string | null = null;
  let releaseGeneration = 0;
  if (environmentRow !== null) {
    const activeValue = environmentRow['activeReleaseId'];
    if (activeValue !== null && (typeof activeValue !== 'string' || !SHA256_DIGEST_PATTERN.test(activeValue))) {
      failOperation();
    }
    activeReleaseId = activeValue;
    releaseGeneration = readStatusGeneration(environmentRow);
  }

  const entryRows = (
    await db
      .prepare(
        'SELECT origin AS origin, revoked AS revoked FROM entries WHERE app_id = ? AND environment = ? ORDER BY origin',
      )
      .bind(appId, environment)
      .all()
  ).results;
  const entries: Array<{ readonly origin: string; readonly revoked: boolean }> = [];
  const seenOrigins = new Set<string>();
  for (const row of entryRows) {
    const origin = row['origin'];
    if (typeof origin !== 'string' || !isCanonicalBareHttpOrigin(origin) || seenOrigins.has(origin)) failOperation();
    seenOrigins.add(origin);
    entries.push({ origin, revoked: readStatusRevoked(row) });
  }

  const releaseRows = (
    await db
      .prepare('SELECT id AS releaseId, revoked AS revoked FROM releases WHERE app_id = ? AND environment = ? ORDER BY id')
      .bind(appId, environment)
      .all()
  ).results;
  const releases: Array<{ readonly releaseId: string; readonly revoked: boolean }> = [];
  const seenReleaseIds = new Set<string>();
  for (const row of releaseRows) {
    const releaseId = readStatusDigest(row, 'releaseId');
    if (seenReleaseIds.has(releaseId)) failOperation();
    seenReleaseIds.add(releaseId);
    releases.push({ releaseId, revoked: readStatusRevoked(row) });
  }

  if ((releaseGeneration === 0) !== (activeReleaseId === null)) failOperation();
  if (activeReleaseId !== null && !seenReleaseIds.has(activeReleaseId)) failOperation();
  if (releaseGeneration === 0 && (entries.length > 0 || releases.length > 0)) failOperation();
  if (environmentRow === null && (entries.length > 0 || releases.length > 0)) failOperation();

  return {
    ok: true,
    appId,
    environment,
    activeReleaseId,
    releaseGeneration,
    entries,
    releases,
  };
}

function configScope(config: HostedAdmitConfig) {
  return {
    appId: config.appId,
    environment: config.environment,
    allowedOrigins: config.allowedOrigins,
    candidateReleaseId: config.candidateReleaseId,
  };
}

export async function runHostedAdmitCommand(argv: readonly string[]): Promise<HostedAdmitReceipt> {
  const command = parseHostedAdmitArgs(argv);
  const config = readHostedAdmitConfig(command.configPath);

  switch (command.kind) {
    case 'verify': {
      const candidate = readCandidate(command.workDir, config);
      return {
        ok: true,
        releaseId: config.candidateReleaseId,
        artifactCount: candidate.artifacts.size,
        origins: [...candidate.lock.app.domains].sort(),
      };
    }
    case 'admit': {
      const candidate = readCandidate(command.workDir, config);
      return withLocalBindings(command.localPersist, async ({ db, bucket }) => {
        try {
          const result = await admitHostedCandidateToD1AndR2({
            db,
            bucket,
            scope: configScope(config),
            publisher: config.publisher,
            operationId: command.operationId,
            expectedGeneration: command.expectedGeneration,
            lock: candidate.lock,
            artifacts: candidate.artifacts,
          });
          return {
            ok: true,
            duplicate: result.duplicate,
            generation: result.generation,
            releaseId: result.releaseId,
          };
        } catch (error) {
          throw normalizeOperationFailure(error);
        }
      });
    }
    case 'rollback':
      return withLocalBindings(command.localPersist, async ({ db, bucket }) => {
        try {
          const result = await rollbackHostedReleaseInD1(db, bucket, {
            appId: config.appId,
            environment: config.environment,
            targetReleaseId: command.targetReleaseId,
            expectedGeneration: command.expectedGeneration,
          });
          return {
            ok: true,
            operationId: command.operationId,
            status: result.status,
            generation: result.releaseGeneration,
            releaseId: result.releaseId,
          };
        } catch (error) {
          throw normalizeOperationFailure(error);
        }
      });
    case 'revoke':
      if (command.targetKind === 'entry' && !config.allowedOrigins.includes(command.target)) {
        failArguments('Entry target is outside configured origins.');
      }
      return withLocalBindings(command.localPersist, async ({ db }) => {
        try {
          if (command.targetKind === 'entry') {
            const result = await revokeHostedEntryInD1(db, { origin: command.target });
            return {
              ok: true,
              kind: 'entry',
              revoked: result.revoked,
              bindingGeneration: result.bindingGeneration,
              target: command.target,
            };
          }
          const result = await revokeHostedReleaseInD1(db, {
            appId: config.appId,
            environment: config.environment,
            releaseId: command.target,
          });
          return {
            ok: true,
            kind: 'release',
            revoked: result.revoked,
            releaseId: result.releaseId,
          };
        } catch (error) {
          throw normalizeOperationFailure(error);
        }
      });
    case 'status':
      return withLocalBindings(command.localPersist, async ({ db }) => {
        try {
          return await readHostedCatalogStatus(db, config.appId, config.environment);
        } catch (error) {
          throw normalizeOperationFailure(error);
        }
      });
    default: {
      const exhaustive: never = command;
      return exhaustive;
    }
  }
}

function normalizeOperationFailure(error: unknown): HostedAdmitCliFailure {
  if (error instanceof HostedAdmitCliFailure) return error;
  if (error instanceof ReleaseGenerationConflict) {
    return new HostedAdmitCliFailure('release-generation-conflict', 'Expected generation does not match the catalog.');
  }
  if (error instanceof StorePublishError) {
    return new HostedAdmitCliFailure(error.code, 'Hosted catalog operation failed.');
  }
  return new HostedAdmitCliFailure('operation-failed', 'Hosted catalog operation failed.');
}

function normalizeFailure(error: unknown): HostedAdmitCliFailure {
  if (error instanceof HostedAdmitCliFailure) return error;
  return normalizeOperationFailure(error);
}

export async function runHostedAdmitCli(argv: readonly string[]): Promise<HostedAdmitCliResult> {
  try {
    const receipt = await runHostedAdmitCommand(argv);
    return { exitCode: 0, output: JSON.stringify(receipt) };
  } catch (error) {
    const failure = normalizeFailure(error);
    return {
      exitCode: 1,
      output: JSON.stringify({ ok: false, error: failure.code, message: failure.message }),
    };
  }
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && pathToFileURL(resolve(invokedPath)).href === import.meta.url) {
  void runHostedAdmitCli(process.argv.slice(2))
    .then((result) => {
      process.stdout.write(`${result.output}\n`);
      process.exitCode = result.exitCode;
    })
    .catch(() => {
      process.stdout.write('{"ok":false,"error":"operation-failed","message":"Hosted catalog operation failed."}\n');
      process.exitCode = 1;
    });
}
