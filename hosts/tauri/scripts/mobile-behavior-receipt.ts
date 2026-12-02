import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXPECTED_SCHEMA = 'aiapp-mobile-expected-v1' as const;
export const RECEIPT_SCHEMA = 'aiapp-mobile-behavior-receipt-v1' as const;
export const EXPECTED_PLUGIN_ID = 'device-file-reader' as const;
export const EXPECTED_PLUGIN_VERSION = '1.1.0' as const;
export const OPAQUE_HANDLE_PREFIX = 'aiapp-file-ref://' as const;
export const EXPECTED_REREAD_CODE = 'handle_released' as const;
export const EXPECTED_IOS_TARGET_BUNDLE_ID = 'com.aiapp.core.desktop' as const;

export type MobilePlatform = 'android' | 'ios';

export interface ExpectedFixture {
  schema: typeof EXPECTED_SCHEMA;
  platform: MobilePlatform;
  runNonce: string;
  fileName: string;
  expectedUtf8Bytes: number;
  expectedSha256Prefix16: string;
  expectedSha256Full: string;
  createdAt: string;
}

export interface MobileBehaviorReceipt {
  schema: typeof RECEIPT_SCHEMA;
  pluginId: typeof EXPECTED_PLUGIN_ID;
  version: typeof EXPECTED_PLUGIN_VERSION;
  platform: MobilePlatform;
  runNonce: string;
  targetBundleId?: string;
  ready?: {
    passed: boolean;
  };
  cancel: {
    passed: boolean;
    bytes: number;
    handleIssued: boolean;
  };
  select: {
    passed: boolean;
    handle?: string;
    handleScheme?: string;
    handleFingerprint?: string;
    utf8Bytes: number;
    sha256Prefix16: string;
    sha256Full?: string;
  };
  read: {
    passed: boolean;
    handleFingerprint?: string;
    utf8Bytes: number;
    sha256Prefix16: string;
    sha256Full?: string;
  };
  release: {
    passed: boolean;
    released: boolean;
    rereadCode: string;
    handleFingerprint?: string;
    rereadHandleFingerprint?: string;
  };
  unauth: {
    passed: boolean;
    pathDenied: boolean;
    handleDenied: boolean;
  };
  xcuitest?: {
    executedTestCount: number;
    passedTestCount: number;
    failedTestCount: number;
    skippedTestCount: number;
  };
  staging?: {
    outsideTargetAppContainer: boolean;
  };
  bridgeObservation?: {
    selectMintedFp: string;
    readOkFp: string;
    releaseOkFp: string;
    rereadDeniedFp: string;
    rereadDeniedCode: string;
  };
}

export interface ValidationSummary {
  ok: true;
  schema: typeof RECEIPT_SCHEMA;
  platform: MobilePlatform;
  runNonce: string;
  pluginId: typeof EXPECTED_PLUGIN_ID;
  version: typeof EXPECTED_PLUGIN_VERSION;
  utf8Bytes: number;
  sha256Prefix16: string;
}

const FORBIDDEN_HANDLE_PATH_SEGMENTS = [
  '/sdcard/',
  '/var/mobile/',
  '/users/',
  '/tmp/',
  'file://',
  'content://',
  '/storage/',
  '/data/',
  '/private/',
  '\\',
] as const;

const PLACEHOLDER_MARKERS = [
  'ios-ui-opaque-session-handle',
  'dummy',
  'placeholder',
  'fake',
  'mock',
  '00000000-0000-0000-0000-000000000000',
  '0000000000000000',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertPlatform(raw: string): MobilePlatform {
  if (raw === 'android' || raw === 'ios') {
    return raw;
  }
  throw new Error(`Invalid platform "${raw}": expected "android" or "ios"`);
}

export function generateExpectedFixture(platform: MobilePlatform): {
  content: string;
  expected: ExpectedFixture;
} {
  const runNonce = randomBytes(16).toString('hex');
  const fileName = `aiapp-r12-${platform}-${runNonce}.txt`;
  const content = `aiapp-r12-${platform}-${runNonce}-你好世界🌍\n`;
  const utf8Buffer = Buffer.from(content, 'utf8');
  const expectedUtf8Bytes = Buffer.byteLength(content, 'utf8');
  const expectedSha256Full = createHash('sha256').update(utf8Buffer).digest('hex');
  const expectedSha256Prefix16 = expectedSha256Full.slice(0, 16);

  return {
    content,
    expected: {
      schema: EXPECTED_SCHEMA,
      platform,
      runNonce,
      fileName,
      expectedUtf8Bytes,
      expectedSha256Prefix16,
      expectedSha256Full,
      createdAt: new Date().toISOString(),
    },
  };
}

export function validateExpectedFixture(raw: unknown): ExpectedFixture {
  if (!isRecord(raw)) {
    throw new Error('Expected fixture must be a JSON object');
  }
  if (raw.schema !== EXPECTED_SCHEMA) {
    throw new Error(`Expected fixture schema must be "${EXPECTED_SCHEMA}", got "${String(raw.schema)}"`);
  }
  if (raw.platform !== 'android' && raw.platform !== 'ios') {
    throw new Error(`Expected fixture platform must be "android" or "ios", got "${String(raw.platform)}"`);
  }
  if (typeof raw.runNonce !== 'string' || raw.runNonce.trim().length === 0) {
    throw new Error('Expected fixture runNonce must be a non-empty string');
  }
  if (typeof raw.fileName !== 'string' || raw.fileName.trim().length === 0) {
    throw new Error('Expected fixture fileName must be a non-empty string');
  }
  if (
    typeof raw.expectedUtf8Bytes !== 'number' ||
    !Number.isSafeInteger(raw.expectedUtf8Bytes) ||
    raw.expectedUtf8Bytes <= 0
  ) {
    throw new Error(`Expected fixture expectedUtf8Bytes must be a positive integer, got "${String(raw.expectedUtf8Bytes)}"`);
  }
  if (
    typeof raw.expectedSha256Prefix16 !== 'string' ||
    !/^[0-9a-f]{16}$/.test(raw.expectedSha256Prefix16)
  ) {
    throw new Error(
      `Expected fixture expectedSha256Prefix16 must be 16 lowercase hex chars, got "${String(raw.expectedSha256Prefix16)}"`,
    );
  }
  if (
    typeof raw.expectedSha256Full !== 'string' ||
    !/^[0-9a-f]{64}$/.test(raw.expectedSha256Full)
  ) {
    throw new Error('Expected fixture expectedSha256Full must be 64 lowercase hex chars');
  }
  if (typeof raw.createdAt !== 'string' || raw.createdAt.trim().length === 0) {
    throw new Error('Expected fixture createdAt must be a non-empty string');
  }

  return {
    schema: EXPECTED_SCHEMA,
    platform: raw.platform,
    runNonce: raw.runNonce,
    fileName: raw.fileName,
    expectedUtf8Bytes: raw.expectedUtf8Bytes,
    expectedSha256Prefix16: raw.expectedSha256Prefix16,
    expectedSha256Full: raw.expectedSha256Full,
    createdAt: raw.createdAt,
  };
}

function assertOpaqueHandle(handle: unknown): string {
  if (typeof handle !== 'string' || handle.trim().length === 0) {
    throw new Error('select.handle must be a non-empty string');
  }
  if (!handle.startsWith(OPAQUE_HANDLE_PREFIX) || handle.length <= OPAQUE_HANDLE_PREFIX.length) {
    throw new Error(`select.handle must start with "${OPAQUE_HANDLE_PREFIX}" followed by an opaque id, got "${handle}"`);
  }
  const normalized = handle.toLowerCase();
  for (const forbidden of FORBIDDEN_HANDLE_PATH_SEGMENTS) {
    if (normalized.includes(forbidden)) {
      throw new Error(`select.handle contains forbidden raw filesystem/URI segment "${forbidden}": "${handle}"`);
    }
  }
  return handle;
}

function assertNoPlaceholderValue(value: string, fieldName: string): void {
  const normalized = value.toLowerCase();
  for (const marker of PLACEHOLDER_MARKERS) {
    if (normalized.includes(marker)) {
      throw new Error(`${fieldName} contains forbidden placeholder/fixed value "${marker}": "${value}"`);
    }
  }
  const stripped = normalized.startsWith(OPAQUE_HANDLE_PREFIX)
    ? normalized.slice(OPAQUE_HANDLE_PREFIX.length)
    : normalized;
  if (/^0+$/.test(stripped.replaceAll('-', ''))) {
    throw new Error(`${fieldName} must not be an all-zero placeholder value: "${value}"`);
  }
}

function assertHex16Fingerprint(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{16}$/.test(value)) {
    throw new Error(`${fieldName} must be 16 lowercase hex chars, got "${String(value)}"`);
  }
  assertNoPlaceholderValue(value, fieldName);
  return value;
}

function assertSha256FullMatch(value: unknown, expectedSha256Full: string, fieldName: string): void {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw new Error(`${fieldName} must be 64 lowercase hex chars, got "${String(value)}"`);
  }
  if (value !== expectedSha256Full) {
    throw new Error(`${fieldName} mismatch: expected "${expectedSha256Full}", got "${value}"`);
  }
}

function validateIosSpecificReceipt(
  expected: ExpectedFixture,
  receiptRaw: Record<string, unknown>,
  select: Record<string, unknown>,
  read: Record<string, unknown>,
  release: Record<string, unknown>,
): void {
  if (receiptRaw.targetBundleId !== EXPECTED_IOS_TARGET_BUNDLE_ID) {
    throw new Error(
      `targetBundleId must be "${EXPECTED_IOS_TARGET_BUNDLE_ID}" for iOS receipt, got "${String(receiptRaw.targetBundleId)}"`,
    );
  }
  if (!isRecord(receiptRaw.ready) || receiptRaw.ready.passed !== true) {
    throw new Error('ready.passed must be true for iOS receipt');
  }

  if (select.handle !== undefined) {
    const handle = assertOpaqueHandle(select.handle);
    assertNoPlaceholderValue(handle, 'select.handle');
    if (select.handleScheme !== undefined && select.handleScheme !== OPAQUE_HANDLE_PREFIX) {
      throw new Error(
        `select.handleScheme must be "${OPAQUE_HANDLE_PREFIX}", got "${String(select.handleScheme)}"`,
      );
    }
  } else if (select.handleScheme !== OPAQUE_HANDLE_PREFIX) {
    throw new Error(
      `select.handleScheme must be "${OPAQUE_HANDLE_PREFIX}" when select.handle is omitted, got "${String(select.handleScheme)}"`,
    );
  }

  const selectFp = assertHex16Fingerprint(select.handleFingerprint, 'select.handleFingerprint');
  assertSha256FullMatch(select.sha256Full, expected.expectedSha256Full, 'select.sha256Full');
  assertSha256FullMatch(read.sha256Full, expected.expectedSha256Full, 'read.sha256Full');

  const readFp = assertHex16Fingerprint(read.handleFingerprint, 'read.handleFingerprint');
  if (readFp !== selectFp) {
    throw new Error(`read.handleFingerprint mismatch: expected "${selectFp}", got "${readFp}"`);
  }

  const releaseFp = assertHex16Fingerprint(release.handleFingerprint, 'release.handleFingerprint');
  if (releaseFp !== selectFp) {
    throw new Error(`release.handleFingerprint mismatch: expected "${selectFp}", got "${releaseFp}"`);
  }

  const rereadFp = assertHex16Fingerprint(release.rereadHandleFingerprint, 'release.rereadHandleFingerprint');
  if (rereadFp !== selectFp) {
    throw new Error(`release.rereadHandleFingerprint mismatch: expected "${selectFp}", got "${rereadFp}"`);
  }

  if (!isRecord(receiptRaw.xcuitest)) {
    throw new Error('Missing or invalid "xcuitest" section in iOS receipt');
  }
  const { executedTestCount, passedTestCount, failedTestCount, skippedTestCount } = receiptRaw.xcuitest;
  if (typeof executedTestCount !== 'number' || !Number.isSafeInteger(executedTestCount) || executedTestCount < 1) {
    throw new Error(`xcuitest.executedTestCount must be >= 1, got ${String(executedTestCount)}`);
  }
  if (typeof passedTestCount !== 'number' || !Number.isSafeInteger(passedTestCount) || passedTestCount < 1) {
    throw new Error(`xcuitest.passedTestCount must be >= 1, got ${String(passedTestCount)}`);
  }
  if (failedTestCount !== 0) {
    throw new Error(`xcuitest.failedTestCount must be 0, got ${String(failedTestCount)}`);
  }
  if (skippedTestCount !== 0) {
    throw new Error(`xcuitest.skippedTestCount must be 0, got ${String(skippedTestCount)}`);
  }

  if (!isRecord(receiptRaw.staging) || receiptRaw.staging.outsideTargetAppContainer !== true) {
    throw new Error('staging.outsideTargetAppContainer must be true for iOS receipt');
  }

  if (receiptRaw.bridgeObservation !== undefined) {
    if (!isRecord(receiptRaw.bridgeObservation)) {
      throw new Error('bridgeObservation must be an object when present');
    }
    for (const fpField of ['selectMintedFp', 'readOkFp', 'releaseOkFp', 'rereadDeniedFp'] as const) {
      const fp = assertHex16Fingerprint(receiptRaw.bridgeObservation[fpField], `bridgeObservation.${fpField}`);
      if (fp !== selectFp) {
        throw new Error(`bridgeObservation.${fpField} mismatch: expected "${selectFp}", got "${fp}"`);
      }
    }
    if (receiptRaw.bridgeObservation.rereadDeniedCode !== EXPECTED_REREAD_CODE) {
      throw new Error(
        `bridgeObservation.rereadDeniedCode must be "${EXPECTED_REREAD_CODE}", got "${String(receiptRaw.bridgeObservation.rereadDeniedCode)}"`,
      );
    }
  }
}

export function validateBehaviorReceipt(expectedRaw: unknown, receiptRaw: unknown): ValidationSummary {
  const expected = validateExpectedFixture(expectedRaw);

  if (!isRecord(receiptRaw)) {
    throw new Error('Behavior receipt must be a JSON object');
  }
  if (receiptRaw.schema !== RECEIPT_SCHEMA) {
    throw new Error(`Invalid receipt schema: expected "${RECEIPT_SCHEMA}", got "${String(receiptRaw.schema)}"`);
  }
  if (receiptRaw.pluginId !== EXPECTED_PLUGIN_ID) {
    throw new Error(`Invalid pluginId: expected "${EXPECTED_PLUGIN_ID}", got "${String(receiptRaw.pluginId)}"`);
  }
  if (receiptRaw.version !== EXPECTED_PLUGIN_VERSION) {
    throw new Error(`Invalid version: expected "${EXPECTED_PLUGIN_VERSION}", got "${String(receiptRaw.version)}"`);
  }
  if (receiptRaw.platform !== expected.platform) {
    throw new Error(`Platform mismatch: expected "${expected.platform}", got "${String(receiptRaw.platform)}"`);
  }
  if (receiptRaw.runNonce !== expected.runNonce) {
    throw new Error(`runNonce mismatch (stale or different run): expected "${expected.runNonce}", got "${String(receiptRaw.runNonce)}"`);
  }

  if (!isRecord(receiptRaw.cancel)) {
    throw new Error('Missing or invalid "cancel" section in receipt');
  }
  if (receiptRaw.cancel.passed !== true) {
    throw new Error('cancel.passed must be true');
  }
  if (receiptRaw.cancel.bytes !== 0) {
    throw new Error(`cancel.bytes must be 0, got ${String(receiptRaw.cancel.bytes)}`);
  }
  if (receiptRaw.cancel.handleIssued !== false) {
    throw new Error(`cancel.handleIssued must be false, got ${String(receiptRaw.cancel.handleIssued)}`);
  }

  if (!isRecord(receiptRaw.select)) {
    throw new Error('Missing or invalid "select" section in receipt');
  }
  if (receiptRaw.select.passed !== true) {
    throw new Error('select.passed must be true');
  }
  if (expected.platform === 'android') {
    assertOpaqueHandle(receiptRaw.select.handle);
  }
  if (receiptRaw.select.utf8Bytes !== expected.expectedUtf8Bytes) {
    throw new Error(
      `select.utf8Bytes mismatch: expected ${expected.expectedUtf8Bytes}, got ${String(receiptRaw.select.utf8Bytes)}`,
    );
  }
  if (receiptRaw.select.sha256Prefix16 !== expected.expectedSha256Prefix16) {
    throw new Error(
      `select.sha256Prefix16 mismatch: expected "${expected.expectedSha256Prefix16}", got "${String(receiptRaw.select.sha256Prefix16)}"`,
    );
  }

  if (!isRecord(receiptRaw.read)) {
    throw new Error('Missing or invalid "read" section in receipt');
  }
  if (receiptRaw.read.passed !== true) {
    throw new Error('read.passed must be true');
  }
  if (receiptRaw.read.utf8Bytes !== expected.expectedUtf8Bytes) {
    throw new Error(
      `read.utf8Bytes mismatch: expected ${expected.expectedUtf8Bytes}, got ${String(receiptRaw.read.utf8Bytes)}`,
    );
  }
  if (receiptRaw.read.sha256Prefix16 !== expected.expectedSha256Prefix16) {
    throw new Error(
      `read.sha256Prefix16 mismatch: expected "${expected.expectedSha256Prefix16}", got "${String(receiptRaw.read.sha256Prefix16)}"`,
    );
  }

  if (!isRecord(receiptRaw.release)) {
    throw new Error('Missing or invalid "release" section in receipt');
  }
  if (receiptRaw.release.passed !== true) {
    throw new Error('release.passed must be true');
  }
  if (receiptRaw.release.released !== true) {
    throw new Error(`release.released must be true, got ${String(receiptRaw.release.released)}`);
  }
  if (receiptRaw.release.rereadCode !== EXPECTED_REREAD_CODE) {
    throw new Error(
      `release.rereadCode must be "${EXPECTED_REREAD_CODE}", got "${String(receiptRaw.release.rereadCode)}"`,
    );
  }

  if (!isRecord(receiptRaw.unauth)) {
    throw new Error('Missing or invalid "unauth" section in receipt');
  }
  if (receiptRaw.unauth.passed !== true) {
    throw new Error('unauth.passed must be true');
  }
  if (receiptRaw.unauth.pathDenied !== true) {
    throw new Error(`unauth.pathDenied must be true, got ${String(receiptRaw.unauth.pathDenied)}`);
  }
  if (receiptRaw.unauth.handleDenied !== true) {
    throw new Error(`unauth.handleDenied must be true, got ${String(receiptRaw.unauth.handleDenied)}`);
  }

  if (expected.platform === 'ios') {
    validateIosSpecificReceipt(
      expected,
      receiptRaw,
      receiptRaw.select,
      receiptRaw.read,
      receiptRaw.release,
    );
  }

  return {
    ok: true,
    schema: RECEIPT_SCHEMA,
    platform: expected.platform,
    runNonce: expected.runNonce,
    pluginId: EXPECTED_PLUGIN_ID,
    version: EXPECTED_PLUGIN_VERSION,
    utf8Bytes: expected.expectedUtf8Bytes,
    sha256Prefix16: expected.expectedSha256Prefix16,
  };
}

function readOptionValue(argv: string[], index: number, flagName: string): { value: string; nextIndex: number } {
  const arg = argv[index] ?? '';
  if (arg.startsWith(`${flagName}=`)) {
    const value = arg.slice(flagName.length + 1);
    if (!value.trim()) {
      throw new Error(`Missing value for ${flagName}`);
    }
    return { value, nextIndex: index };
  }
  const nextArg = argv[index + 1];
  if (nextArg === undefined || !nextArg.trim()) {
    throw new Error(`Missing value for ${flagName}`);
  }
  return { value: nextArg, nextIndex: index + 1 };
}

function printUsage(): void {
  console.log(`Usage:
  pnpm exec tsx hosts/tauri/scripts/mobile-behavior-receipt.ts generate --platform <android|ios> --out-file <path-to-txt> --out-expected <path-to-expected.json>
  pnpm exec tsx hosts/tauri/scripts/mobile-behavior-receipt.ts validate --expected <expected.json> --receipt <receipt.json>`);
}

function readJsonFile(filePath: string, label: string): unknown {
  let rawText: string;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read ${label} file "${filePath}": ${message}`);
  }
  try {
    return JSON.parse(rawText) as unknown;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse ${label} JSON "${filePath}": ${message}`);
  }
}

function runGenerate(argv: string[]): void {
  let platformRaw: string | undefined;
  let outFile: string | undefined;
  let outExpected: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--platform' || arg.startsWith('--platform=')) {
      const { value, nextIndex } = readOptionValue(argv, i, '--platform');
      platformRaw = value.trim();
      i = nextIndex;
    } else if (arg === '--out-file' || arg.startsWith('--out-file=')) {
      const { value, nextIndex } = readOptionValue(argv, i, '--out-file');
      outFile = value.trim();
      i = nextIndex;
    } else if (arg === '--out-expected' || arg.startsWith('--out-expected=')) {
      const { value, nextIndex } = readOptionValue(argv, i, '--out-expected');
      outExpected = value.trim();
      i = nextIndex;
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      return;
    } else {
      throw new Error(`Unknown option for generate: ${arg}`);
    }
  }

  if (!platformRaw) throw new Error('Missing required option --platform <android|ios>');
  if (!outFile) throw new Error('Missing required option --out-file <path-to-txt>');
  if (!outExpected) throw new Error('Missing required option --out-expected <path-to-expected.json>');

  const platform = assertPlatform(platformRaw);
  const { content, expected } = generateExpectedFixture(platform);

  const resolvedOutFile = resolve(outFile);
  const resolvedOutExpected = resolve(outExpected);
  mkdirSync(dirname(resolvedOutFile), { recursive: true });
  mkdirSync(dirname(resolvedOutExpected), { recursive: true });

  writeFileSync(resolvedOutFile, content, 'utf8');
  writeFileSync(resolvedOutExpected, `${JSON.stringify(expected, null, 2)}\n`, 'utf8');

  console.log(
    JSON.stringify({
      ok: true,
      schema: expected.schema,
      platform: expected.platform,
      runNonce: expected.runNonce,
      fileName: expected.fileName,
      expectedUtf8Bytes: expected.expectedUtf8Bytes,
      expectedSha256Prefix16: expected.expectedSha256Prefix16,
      outFile: resolvedOutFile,
      outExpected: resolvedOutExpected,
    }),
  );
}

function runValidate(argv: string[]): void {
  let expectedPath: string | undefined;
  let receiptPath: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--expected' || arg.startsWith('--expected=')) {
      const { value, nextIndex } = readOptionValue(argv, i, '--expected');
      expectedPath = value.trim();
      i = nextIndex;
    } else if (arg === '--receipt' || arg.startsWith('--receipt=')) {
      const { value, nextIndex } = readOptionValue(argv, i, '--receipt');
      receiptPath = value.trim();
      i = nextIndex;
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      return;
    } else {
      throw new Error(`Unknown option for validate: ${arg}`);
    }
  }

  if (!expectedPath) throw new Error('Missing required option --expected <expected.json>');
  if (!receiptPath) throw new Error('Missing required option --receipt <receipt.json>');

  const expectedRaw = readJsonFile(resolve(expectedPath), 'expected');
  const receiptRaw = readJsonFile(resolve(receiptPath), 'receipt');
  const summary = validateBehaviorReceipt(expectedRaw, receiptRaw);

  console.log(JSON.stringify(summary));
}

export function main(argv: string[]): void {
  const subcommand = argv[0];
  if (!subcommand || subcommand === '--help' || subcommand === '-h') {
    printUsage();
    return;
  }
  if (subcommand === 'generate') {
    runGenerate(argv.slice(1));
    return;
  }
  if (subcommand === 'validate') {
    runValidate(argv.slice(1));
    return;
  }
  throw new Error(`Unknown subcommand "${subcommand}": expected "generate" or "validate"`);
}

function isMainEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(entry) === fileURLToPath(import.meta.url);
  }
}

if (isMainEntrypoint()) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[mobile-behavior-receipt] ERROR: ${message}`);
    process.exitCode = 1;
  }
}
