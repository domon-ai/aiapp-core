import { readFileSync } from 'node:fs';

import { ContractError } from '../contracts/errors.js';
import {
  expectArray,
  expectBoolean,
  expectCanonicalRelativePath,
  expectNonEmptyString,
  expectObject,
  fmt,
} from '../contracts/validate.js';

export type NonEmpty<T> = readonly [T, ...T[]];

export type WorkerName = string & { readonly __brand: 'WorkerName' };
export type CompatibilityDate = string & { readonly __brand: 'CompatibilityDate' };
export type BindingIdentifier = string & { readonly __brand: 'BindingIdentifier' };
export type HttpsOrigin = string & { readonly __brand: 'HttpsOrigin' };
export type CloudflareUuid = string & { readonly __brand: 'CloudflareUuid' };
export type CloudflareAccountId = string & { readonly __brand: 'CloudflareAccountId' };
export type R2BucketName = string & { readonly __brand: 'R2BucketName' };

export type StagingValidationMode = 'deploy' | 'template';

export const REQUIRED_STAGING_D1_BINDINGS = ['CATALOG_DB'] as const;
export const REQUIRED_STAGING_R2_BINDINGS = ['ARTIFACTS_BUCKET'] as const;
export const REQUIRED_STAGING_VAR_KEYS = [
  'AIAPP_ENV',
  'AIAPP_ALLOWED_ORIGINS',
  'AIAPP_RELEASE_CATALOG_MODE',
  'AIAPP_SSO_ISSUER',
] as const;
export const REQUIRED_STAGING_SECRET_ENV_KEYS = [
  'AIAPP_SESSION_SECRET',
  'STORE_PUBLISH_IDENTITY',
  'STORE_PUBLISH_TOKEN',
] as const;
export const REQUIRED_DEPLOY_ENV_KEYS = [
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  ...REQUIRED_STAGING_SECRET_ENV_KEYS,
] as const;

const WORKER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const COMPATIBILITY_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const BINDING_IDENTIFIER_RE = /^[A-Z][A-Z0-9_]*$/;
const CLOUDFLARE_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZERO_UUID = '00000000-0000-0000-0000-000000000000';
const CLOUDFLARE_ACCOUNT_ID_RE = /^[0-9a-f]{32}$/i;
const R2_BUCKET_NAME_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const ROUTE_PATTERN_RE = /^[a-z0-9][a-z0-9.-]*[a-z0-9](?:\/[^\s]*)?$/i;
const PLACEHOLDER_RE = /^(?:REPLACE_WITH_[A-Z0-9_]+|<[^<>]+>|TODO|CHANGEME|TBD)$/i;
const FORBIDDEN_PLAINTEXT_VAR_KEY_RE = /(?:SECRET|TOKEN|PASSWORD|PRIVATE_KEY|API_KEY)/i;
const MIN_SECRET_LENGTH = 16;

export interface WranglerD1DatabaseBinding {
  readonly binding: BindingIdentifier;
  readonly databaseName: string;
  readonly databaseId: CloudflareUuid | string;
  readonly databaseIdIsPlaceholder: boolean;
  readonly migrationsDir: string;
}

export interface WranglerR2BucketBinding {
  readonly binding: BindingIdentifier;
  readonly bucketName: R2BucketName;
  readonly previewBucketName?: R2BucketName;
}

export interface WranglerRouteBinding {
  readonly pattern: string;
  readonly customDomain: boolean;
}

export interface WranglerObservabilityConfig {
  readonly enabled: true;
  readonly tracesEnabled: true;
}

export interface WranglerStagingVars {
  readonly AIAPP_ENV: 'staging';
  readonly AIAPP_ALLOWED_ORIGINS: NonEmpty<HttpsOrigin>;
  readonly AIAPP_RELEASE_CATALOG_MODE: 'read-only';
  readonly AIAPP_SSO_ISSUER: string;
  readonly extra: Readonly<Record<string, string>>;
}

export interface WranglerStagingConfig {
  readonly name: WorkerName;
  readonly accountId: CloudflareAccountId | string;
  readonly accountIdIsPlaceholder: boolean;
  readonly main: string;
  readonly compatibilityDate: CompatibilityDate;
  readonly compatibilityFlags: readonly string[];
  readonly workersDev: false;
  readonly observability: WranglerObservabilityConfig;
  readonly routes: NonEmpty<WranglerRouteBinding>;
  readonly d1Databases: NonEmpty<WranglerD1DatabaseBinding>;
  readonly r2Buckets: NonEmpty<WranglerR2BucketBinding>;
  readonly vars: WranglerStagingVars;
  readonly requiredSecrets: NonEmpty<string>;
}

export interface StagingRuntimeEnv {
  readonly CLOUDFLARE_API_TOKEN: string;
  readonly CLOUDFLARE_ACCOUNT_ID: CloudflareAccountId;
  readonly AIAPP_SESSION_SECRET: string;
  readonly STORE_PUBLISH_IDENTITY: string;
  readonly STORE_PUBLISH_TOKEN: string;
  readonly extraSecrets: Readonly<Record<string, string>>;
}

export type StagingParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ContractError };

export type StagingPreflightVerdict =
  | {
      readonly kind: 'ready';
      readonly config: WranglerStagingConfig;
      readonly env: StagingRuntimeEnv;
    }
  | {
      readonly kind: 'template-only';
      readonly config: WranglerStagingConfig;
      readonly pendingPlaceholders: NonEmpty<string>;
    }
  | {
      readonly kind: 'blocked';
      readonly errors: NonEmpty<string>;
    };

function isNonEmpty<T>(items: readonly T[]): items is NonEmpty<T> {
  return items.length > 0;
}

export function isPlaceholderValue(input: string): boolean {
  const trimmed = input.trim();
  return (
    trimmed.length === 0 ||
    PLACEHOLDER_RE.test(trimmed) ||
    trimmed.toLowerCase() === ZERO_UUID
  );
}

export function isWorkerName(input: unknown): input is WorkerName {
  return typeof input === 'string' && WORKER_NAME_RE.test(input);
}

export function isCompatibilityDate(input: unknown): input is CompatibilityDate {
  if (typeof input !== 'string') {
    return false;
  }
  const match = COMPATIBILITY_DATE_RE.exec(input);
  if (match === null) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

export function isBindingIdentifier(input: unknown): input is BindingIdentifier {
  return typeof input === 'string' && BINDING_IDENTIFIER_RE.test(input);
}

export function isCloudflareUuid(input: unknown): input is CloudflareUuid {
  return (
    typeof input === 'string' &&
    CLOUDFLARE_UUID_RE.test(input) &&
    input.toLowerCase() !== ZERO_UUID
  );
}

export function isCloudflareAccountId(input: unknown): input is CloudflareAccountId {
  return typeof input === 'string' && CLOUDFLARE_ACCOUNT_ID_RE.test(input);
}

export function isR2BucketName(input: unknown): input is R2BucketName {
  return typeof input === 'string' && R2_BUCKET_NAME_RE.test(input);
}

export function isHttpsOrigin(input: unknown): input is HttpsOrigin {
  if (typeof input !== 'string' || input.length === 0 || /\s/.test(input)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') {
    return false;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return false;
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
    return false;
  }
  return parsed.origin === input;
}

function isHttpsUrl(input: string): boolean {
  if (input.length === 0 || /\s/.test(input)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') {
    return false;
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return host !== 'localhost' && host !== '127.0.0.1' && host !== '::1';
}

export function stripJsoncCommentsAndTrailingCommas(raw: string): string {
  const out: string[] = [];
  let i = 0;
  let inString = false;
  let escaped = false;

  while (i < raw.length) {
    const ch = raw[i] ?? '';
    const next = raw[i + 1] ?? '';

    if (inString) {
      out.push(ch);
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out.push(ch);
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n' && raw[i] !== '\r') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      let closed = false;
      while (i < raw.length) {
        if (raw[i] === '*' && raw[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        if (raw[i] === '\n') {
          out.push('\n');
        }
        i += 1;
      }
      if (!closed) {
        throw new ContractError('jsonc: unterminated block comment');
      }
      continue;
    }

    out.push(ch);
    i += 1;
  }

  const withoutComments = out.join('');
  const cleaned: string[] = [];
  inString = false;
  escaped = false;

  for (let idx = 0; idx < withoutComments.length; idx += 1) {
    const ch = withoutComments[idx] ?? '';
    if (inString) {
      cleaned.push(ch);
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      cleaned.push(ch);
      continue;
    }

    if (ch === ',') {
      let lookahead = idx + 1;
      while (lookahead < withoutComments.length && /\s/.test(withoutComments[lookahead] ?? '')) {
        lookahead += 1;
      }
      const follower = withoutComments[lookahead];
      if (follower === '}' || follower === ']') {
        continue;
      }
    }

    cleaned.push(ch);
  }

  return cleaned.join('');
}

export function parseJsonc(raw: string, where = 'wrangler-staging.jsonc'): unknown {
  const jsonText = stripJsoncCommentsAndTrailingCommas(raw);
  try {
    return JSON.parse(jsonText);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ContractError(`${where}: invalid JSONC syntax: ${detail}`);
  }
}

function parseD1Binding(
  raw: unknown,
  mode: StagingValidationMode,
  where: string,
): WranglerD1DatabaseBinding {
  const obj = expectObject(raw, where);
  const binding = obj['binding'];
  if (!isBindingIdentifier(binding)) {
    throw new ContractError(
      `${where}.binding: expected UPPER_SNAKE_CASE binding identifier, got ${fmt(binding)}`,
    );
  }
  const databaseName = expectNonEmptyString(obj['database_name'], `${where}.database_name`);
  if (!WORKER_NAME_RE.test(databaseName)) {
    throw new ContractError(
      `${where}.database_name: expected lowercase slug matching /^[a-z0-9][a-z0-9-]{0,62}$/, got ${fmt(databaseName)}`,
    );
  }
  const rawDbId = expectNonEmptyString(obj['database_id'], `${where}.database_id`);
  const databaseIdIsPlaceholder = isPlaceholderValue(rawDbId);
  if (databaseIdIsPlaceholder) {
    if (mode === 'deploy') {
      throw new ContractError(
        `${where}.database_id: placeholder value ${fmt(rawDbId)} is forbidden in deploy mode`,
      );
    }
  } else if (!isCloudflareUuid(rawDbId)) {
    throw new ContractError(
      `${where}.database_id: expected non-zero Cloudflare D1 UUID, got ${fmt(rawDbId)}`,
    );
  }
  const migrationsDir = expectCanonicalRelativePath(
    obj['migrations_dir'],
    `${where}.migrations_dir`,
    { forbidDevLocks: true },
  );
  return {
    binding,
    databaseName,
    databaseId: rawDbId,
    databaseIdIsPlaceholder,
    migrationsDir,
  };
}

function parseR2Binding(raw: unknown, where: string): WranglerR2BucketBinding {
  const obj = expectObject(raw, where);
  const binding = obj['binding'];
  if (!isBindingIdentifier(binding)) {
    throw new ContractError(
      `${where}.binding: expected UPPER_SNAKE_CASE binding identifier, got ${fmt(binding)}`,
    );
  }
  const bucketName = obj['bucket_name'];
  if (!isR2BucketName(bucketName)) {
    throw new ContractError(
      `${where}.bucket_name: expected valid R2 bucket name (3-63 lowercase letters, digits, hyphens), got ${fmt(bucketName)}`,
    );
  }
  const rawPreview = obj['preview_bucket_name'];
  if (rawPreview !== undefined) {
    if (!isR2BucketName(rawPreview)) {
      throw new ContractError(
        `${where}.preview_bucket_name: expected valid R2 bucket name, got ${fmt(rawPreview)}`,
      );
    }
    return { binding, bucketName, previewBucketName: rawPreview };
  }
  return { binding, bucketName };
}

function parseRouteBinding(raw: unknown, where: string): WranglerRouteBinding {
  const obj = expectObject(raw, where);
  const pattern = expectNonEmptyString(obj['pattern'], `${where}.pattern`);
  if (!ROUTE_PATTERN_RE.test(pattern)) {
    throw new ContractError(`${where}.pattern: invalid Workers route pattern ${fmt(pattern)}`);
  }
  const customDomain = expectBoolean(obj['custom_domain'], `${where}.custom_domain`);
  return { pattern, customDomain };
}

function parseStagingVars(raw: unknown, where: string): WranglerStagingVars {
  const obj = expectObject(raw, where);
  const extra: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj)) {
    const strValue = expectNonEmptyString(value, `${where}.${key}`);
    if (FORBIDDEN_PLAINTEXT_VAR_KEY_RE.test(key)) {
      throw new ContractError(
        `${where}.${key}: secret-like key must not be stored in plaintext vars (declare under secrets.required and set via wrangler secret put)`,
      );
    }
    if (
      key !== 'AIAPP_ENV' &&
      key !== 'AIAPP_ALLOWED_ORIGINS' &&
      key !== 'AIAPP_RELEASE_CATALOG_MODE' &&
      key !== 'AIAPP_SSO_ISSUER'
    ) {
      extra[key] = strValue;
    }
  }

  if (obj['AIAPP_ENV'] !== 'staging') {
    throw new ContractError(`${where}.AIAPP_ENV: expected "staging", got ${fmt(obj['AIAPP_ENV'])}`);
  }

  const rawOrigins = expectNonEmptyString(
    obj['AIAPP_ALLOWED_ORIGINS'],
    `${where}.AIAPP_ALLOWED_ORIGINS`,
  );
  const seenOrigins = new Set<string>();
  const origins: HttpsOrigin[] = [];
  for (const [idx, part] of rawOrigins.split(',').entries()) {
    const trimmed = part.trim();
    if (!isHttpsOrigin(trimmed)) {
      throw new ContractError(
        `${where}.AIAPP_ALLOWED_ORIGINS[${idx}]: expected non-loopback https origin without path/query, got ${fmt(trimmed)}`,
      );
    }
    if (seenOrigins.has(trimmed)) {
      throw new ContractError(
        `${where}.AIAPP_ALLOWED_ORIGINS[${idx}]: duplicate origin ${fmt(trimmed)}`,
      );
    }
    seenOrigins.add(trimmed);
    origins.push(trimmed);
  }
  if (!isNonEmpty(origins)) {
    throw new ContractError(`${where}.AIAPP_ALLOWED_ORIGINS: must declare at least one origin`);
  }

  if (obj['AIAPP_RELEASE_CATALOG_MODE'] !== 'read-only') {
    throw new ContractError(
      `${where}.AIAPP_RELEASE_CATALOG_MODE: expected "read-only", got ${fmt(obj['AIAPP_RELEASE_CATALOG_MODE'])}`,
    );
  }

  const ssoIssuer = expectNonEmptyString(obj['AIAPP_SSO_ISSUER'], `${where}.AIAPP_SSO_ISSUER`);
  if (!isHttpsUrl(ssoIssuer)) {
    throw new ContractError(
      `${where}.AIAPP_SSO_ISSUER: expected non-loopback https URL, got ${fmt(ssoIssuer)}`,
    );
  }

  return {
    AIAPP_ENV: 'staging',
    AIAPP_ALLOWED_ORIGINS: origins,
    AIAPP_RELEASE_CATALOG_MODE: 'read-only',
    AIAPP_SSO_ISSUER: ssoIssuer,
    extra,
  };
}

export function parseWranglerStagingConfig(
  input: unknown,
  options?: { readonly mode?: StagingValidationMode; readonly where?: string },
): WranglerStagingConfig {
  const mode: StagingValidationMode = options?.mode ?? 'deploy';
  const where = options?.where ?? 'wranglerStaging';
  const root = expectObject(input, where);

  const name = root['name'];
  if (!isWorkerName(name)) {
    throw new ContractError(
      `${where}.name: expected lowercase Worker name matching /^[a-z0-9][a-z0-9-]{0,62}$/, got ${fmt(name)}`,
    );
  }
  if (!name.includes('staging')) {
    throw new ContractError(
      `${where}.name: staging Worker name must explicitly include "staging" to prevent production collisions, got ${fmt(name)}`,
    );
  }

  const rawAccountId = expectNonEmptyString(root['account_id'], `${where}.account_id`);
  const accountIdIsPlaceholder = isPlaceholderValue(rawAccountId);
  if (accountIdIsPlaceholder) {
    if (mode === 'deploy') {
      throw new ContractError(
        `${where}.account_id: placeholder value ${fmt(rawAccountId)} is forbidden in deploy mode`,
      );
    }
  } else if (!isCloudflareAccountId(rawAccountId)) {
    throw new ContractError(
      `${where}.account_id: expected 32-character hex Cloudflare account ID, got ${fmt(rawAccountId)}`,
    );
  }

  const main = expectCanonicalRelativePath(root['main'], `${where}.main`, {
    forbidDevLocks: true,
  });

  const compatibilityDate = root['compatibility_date'];
  if (!isCompatibilityDate(compatibilityDate)) {
    throw new ContractError(
      `${where}.compatibility_date: expected valid YYYY-MM-DD date, got ${fmt(compatibilityDate)}`,
    );
  }

  const rawFlags = root['compatibility_flags'];
  const compatibilityFlags: string[] = [];
  if (rawFlags !== undefined) {
    const arr = expectArray(rawFlags, `${where}.compatibility_flags`);
    const seen = new Set<string>();
    for (const [idx, item] of arr.entries()) {
      const flag = expectNonEmptyString(item, `${where}.compatibility_flags[${idx}]`);
      if (seen.has(flag)) {
        throw new ContractError(
          `${where}.compatibility_flags[${idx}]: duplicate compatibility flag ${fmt(flag)}`,
        );
      }
      seen.add(flag);
      compatibilityFlags.push(flag);
    }
  }

  if (root['workers_dev'] !== false) {
    throw new ContractError(
      `${where}.workers_dev: staging must set workers_dev: false and bind explicit routes, got ${fmt(root['workers_dev'])}`,
    );
  }

  const obsObj = expectObject(root['observability'], `${where}.observability`);
  if (obsObj['enabled'] !== true) {
    throw new ContractError(
      `${where}.observability.enabled: expected true, got ${fmt(obsObj['enabled'])}`,
    );
  }
  const tracesObj = expectObject(obsObj['traces'], `${where}.observability.traces`);
  if (tracesObj['enabled'] !== true) {
    throw new ContractError(
      `${where}.observability.traces.enabled: expected true, got ${fmt(tracesObj['enabled'])}`,
    );
  }

  const rawRoutes = expectArray(root['routes'], `${where}.routes`);
  const parsedRoutes = rawRoutes.map((item, idx) =>
    parseRouteBinding(item, `${where}.routes[${idx}]`),
  );
  if (!isNonEmpty(parsedRoutes)) {
    throw new ContractError(`${where}.routes: must declare at least one staging route`);
  }

  const rawD1 = expectArray(root['d1_databases'], `${where}.d1_databases`);
  const seenD1Bindings = new Set<string>();
  const parsedD1 = rawD1.map((item, idx) => {
    const parsed = parseD1Binding(item, mode, `${where}.d1_databases[${idx}]`);
    if (seenD1Bindings.has(parsed.binding)) {
      throw new ContractError(
        `${where}.d1_databases[${idx}].binding: duplicate D1 binding ${fmt(parsed.binding)}`,
      );
    }
    seenD1Bindings.add(parsed.binding);
    return parsed;
  });
  if (!isNonEmpty(parsedD1)) {
    throw new ContractError(`${where}.d1_databases: must declare at least one D1 database binding`);
  }
  for (const requiredBinding of REQUIRED_STAGING_D1_BINDINGS) {
    if (!seenD1Bindings.has(requiredBinding)) {
      throw new ContractError(
        `${where}.d1_databases: missing required D1 binding ${fmt(requiredBinding)}`,
      );
    }
  }

  const rawR2 = expectArray(root['r2_buckets'], `${where}.r2_buckets`);
  const seenR2Bindings = new Set<string>();
  const parsedR2 = rawR2.map((item, idx) => {
    const parsed = parseR2Binding(item, `${where}.r2_buckets[${idx}]`);
    if (seenR2Bindings.has(parsed.binding)) {
      throw new ContractError(
        `${where}.r2_buckets[${idx}].binding: duplicate R2 binding ${fmt(parsed.binding)}`,
      );
    }
    if (seenD1Bindings.has(parsed.binding)) {
      throw new ContractError(
        `${where}.r2_buckets[${idx}].binding: binding ${fmt(parsed.binding)} collides with a D1 binding`,
      );
    }
    seenR2Bindings.add(parsed.binding);
    return parsed;
  });
  if (!isNonEmpty(parsedR2)) {
    throw new ContractError(`${where}.r2_buckets: must declare at least one R2 bucket binding`);
  }
  for (const requiredBinding of REQUIRED_STAGING_R2_BINDINGS) {
    if (!seenR2Bindings.has(requiredBinding)) {
      throw new ContractError(
        `${where}.r2_buckets: missing required R2 binding ${fmt(requiredBinding)}`,
      );
    }
  }

  const vars = parseStagingVars(root['vars'], `${where}.vars`);

  const secretsObj = expectObject(root['secrets'], `${where}.secrets`);
  const rawRequiredSecrets = expectArray(secretsObj['required'], `${where}.secrets.required`);
  const seenSecrets = new Set<string>();
  const requiredSecrets: string[] = [];
  for (const [idx, item] of rawRequiredSecrets.entries()) {
    const key = expectNonEmptyString(item, `${where}.secrets.required[${idx}]`);
    if (!isBindingIdentifier(key)) {
      throw new ContractError(
        `${where}.secrets.required[${idx}]: expected UPPER_SNAKE_CASE secret env key, got ${fmt(key)}`,
      );
    }
    if (seenSecrets.has(key)) {
      throw new ContractError(
        `${where}.secrets.required[${idx}]: duplicate required secret ${fmt(key)}`,
      );
    }
    seenSecrets.add(key);
    requiredSecrets.push(key);
  }
  for (const mandatorySecret of REQUIRED_STAGING_SECRET_ENV_KEYS) {
    if (!seenSecrets.has(mandatorySecret)) {
      throw new ContractError(
        `${where}.secrets.required: missing mandatory secret declaration ${fmt(mandatorySecret)}`,
      );
    }
  }
  if (!isNonEmpty(requiredSecrets)) {
    throw new ContractError(`${where}.secrets.required: must list mandatory staging secrets`);
  }

  return {
    name,
    accountId: rawAccountId,
    accountIdIsPlaceholder,
    main,
    compatibilityDate,
    compatibilityFlags,
    workersDev: false,
    observability: { enabled: true, tracesEnabled: true },
    routes: parsedRoutes,
    d1Databases: parsedD1,
    r2Buckets: parsedR2,
    vars,
    requiredSecrets,
  };
}

export function safeParseWranglerStagingConfig(
  input: unknown,
  options?: { readonly mode?: StagingValidationMode; readonly where?: string },
): StagingParseResult<WranglerStagingConfig> {
  try {
    return { ok: true, value: parseWranglerStagingConfig(input, options) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof ContractError ? err : new ContractError(String(err)),
    };
  }
}

export function loadWranglerStagingConfigFile(
  filePath: string,
  options?: { readonly mode?: StagingValidationMode },
): WranglerStagingConfig {
  let rawText: string;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ContractError(`wranglerStaging: cannot read ${filePath}: ${detail}`);
  }
  const parsed = parseJsonc(rawText, filePath);
  return parseWranglerStagingConfig(parsed, { mode: options?.mode, where: filePath });
}

function readSecretEnvVar(
  envObj: Record<string, unknown>,
  key: string,
  where: string,
  minLength: number,
): string {
  const raw = envObj[key];
  if (typeof raw !== 'string') {
    throw new ContractError(`${where}.${key}: required environment variable is missing`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || isPlaceholderValue(trimmed)) {
    throw new ContractError(`${where}.${key}: required environment variable is empty or placeholder`);
  }
  if (trimmed.length < minLength) {
    throw new ContractError(
      `${where}.${key}: value must be at least ${String(minLength)} characters`,
    );
  }
  return trimmed;
}

export function parseStagingRuntimeEnv(
  env: unknown,
  options?: {
    readonly requiredSecrets?: readonly string[];
    readonly expectedAccountId?: string;
    readonly where?: string;
  },
): StagingRuntimeEnv {
  const where = options?.where ?? 'stagingEnv';
  const envObj = expectObject(env, where);

  const apiToken = readSecretEnvVar(envObj, 'CLOUDFLARE_API_TOKEN', where, MIN_SECRET_LENGTH);
  const rawAccountId = envObj['CLOUDFLARE_ACCOUNT_ID'];
  if (!isCloudflareAccountId(rawAccountId)) {
    throw new ContractError(
      `${where}.CLOUDFLARE_ACCOUNT_ID: expected 32-character hex Cloudflare account ID, got ${fmt(rawAccountId)}`,
    );
  }
  if (
    options?.expectedAccountId !== undefined &&
    !isPlaceholderValue(options.expectedAccountId) &&
    rawAccountId.toLowerCase() !== options.expectedAccountId.toLowerCase()
  ) {
    throw new ContractError(
      `${where}.CLOUDFLARE_ACCOUNT_ID: does not match wrangler account_id (${options.expectedAccountId})`,
    );
  }

  const sessionSecret = readSecretEnvVar(envObj, 'AIAPP_SESSION_SECRET', where, MIN_SECRET_LENGTH);
  const publishIdentity = readSecretEnvVar(envObj, 'STORE_PUBLISH_IDENTITY', where, 3);
  const publishToken = readSecretEnvVar(envObj, 'STORE_PUBLISH_TOKEN', where, MIN_SECRET_LENGTH);

  const extraSecrets: Record<string, string> = {};
  for (const key of options?.requiredSecrets ?? []) {
    if (
      key === 'AIAPP_SESSION_SECRET' ||
      key === 'STORE_PUBLISH_IDENTITY' ||
      key === 'STORE_PUBLISH_TOKEN'
    ) {
      continue;
    }
    extraSecrets[key] = readSecretEnvVar(envObj, key, where, MIN_SECRET_LENGTH);
  }

  return {
    CLOUDFLARE_API_TOKEN: apiToken,
    CLOUDFLARE_ACCOUNT_ID: rawAccountId,
    AIAPP_SESSION_SECRET: sessionSecret,
    STORE_PUBLISH_IDENTITY: publishIdentity,
    STORE_PUBLISH_TOKEN: publishToken,
    extraSecrets,
  };
}

export function evaluateStagingDeployPreflight(args: {
  readonly configInput: unknown;
  readonly envInput?: unknown;
  readonly mode?: StagingValidationMode;
}): StagingPreflightVerdict {
  const mode: StagingValidationMode = args.mode ?? 'deploy';
  const parsedConfig = safeParseWranglerStagingConfig(args.configInput, { mode });
  if (!parsedConfig.ok) {
    return { kind: 'blocked', errors: [parsedConfig.error.message] };
  }

  const config = parsedConfig.value;
  switch (mode) {
    case 'template': {
      const pending: string[] = [];
      if (config.accountIdIsPlaceholder) {
        pending.push(`account_id=${config.accountId}`);
      }
      for (const db of config.d1Databases) {
        if (db.databaseIdIsPlaceholder) {
          pending.push(`d1_databases[${db.binding}].database_id=${db.databaseId}`);
        }
      }
      if (isNonEmpty(pending)) {
        return { kind: 'template-only', config, pendingPlaceholders: pending };
      }
      break;
    }
    case 'deploy':
      break;
    default: {
      const _exhaustive: never = mode;
      return _exhaustive;
    }
  }

  try {
    const env = parseStagingRuntimeEnv(args.envInput, {
      requiredSecrets: config.requiredSecrets,
      expectedAccountId: config.accountId,
    });
    return { kind: 'ready', config, env };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { kind: 'blocked', errors: [message] };
  }
}
