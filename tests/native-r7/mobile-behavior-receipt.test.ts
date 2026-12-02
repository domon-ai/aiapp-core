import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  EXPECTED_IOS_TARGET_BUNDLE_ID,
  EXPECTED_PLUGIN_ID,
  EXPECTED_PLUGIN_VERSION,
  EXPECTED_REREAD_CODE,
  EXPECTED_SCHEMA,
  OPAQUE_HANDLE_PREFIX,
  RECEIPT_SCHEMA,
  generateExpectedFixture,
  validateBehaviorReceipt,
  type ExpectedFixture,
  type MobileBehaviorReceipt,
  type MobilePlatform,
} from '../../hosts/tauri/scripts/mobile-behavior-receipt.js';

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..');
const CLI_SCRIPT = resolve(REPO_ROOT, 'hosts', 'tauri', 'scripts', 'mobile-behavior-receipt.ts');

function buildValidReceipt(expected: ExpectedFixture): MobileBehaviorReceipt {
  const base: MobileBehaviorReceipt = {
    schema: RECEIPT_SCHEMA,
    pluginId: EXPECTED_PLUGIN_ID,
    version: EXPECTED_PLUGIN_VERSION,
    platform: expected.platform,
    runNonce: expected.runNonce,
    cancel: {
      passed: true,
      bytes: 0,
      handleIssued: false,
    },
    select: {
      passed: true,
      handle: `aiapp-file-ref://${expected.platform}-${expected.runNonce.slice(0, 12)}`,
      utf8Bytes: expected.expectedUtf8Bytes,
      sha256Prefix16: expected.expectedSha256Prefix16,
    },
    read: {
      passed: true,
      utf8Bytes: expected.expectedUtf8Bytes,
      sha256Prefix16: expected.expectedSha256Prefix16,
    },
    release: {
      passed: true,
      released: true,
      rereadCode: EXPECTED_REREAD_CODE,
    },
    unauth: {
      passed: true,
      pathDenied: true,
      handleDenied: true,
    },
  };

  if (expected.platform === 'ios') {
    const fp = createHash('sha256').update(`ios-fp-${expected.runNonce}`).digest('hex').slice(0, 16);
    base.targetBundleId = EXPECTED_IOS_TARGET_BUNDLE_ID;
    base.ready = { passed: true };
    delete base.select.handle;
    base.select.handleScheme = OPAQUE_HANDLE_PREFIX;
    base.select.handleFingerprint = fp;
    base.select.sha256Full = expected.expectedSha256Full;
    base.read.handleFingerprint = fp;
    base.read.sha256Full = expected.expectedSha256Full;
    base.release.handleFingerprint = fp;
    base.release.rereadHandleFingerprint = fp;
    base.xcuitest = {
      executedTestCount: 1,
      passedTestCount: 1,
      failedTestCount: 0,
      skippedTestCount: 0,
    };
    base.staging = {
      outsideTargetAppContainer: true,
    };
    base.bridgeObservation = {
      selectMintedFp: fp,
      readOkFp: fp,
      releaseOkFp: fp,
      rereadDeniedFp: fp,
      rereadDeniedCode: EXPECTED_REREAD_CODE,
    };
  }

  return base;
}

for (const platform of ['android', 'ios'] as const satisfies readonly MobilePlatform[]) {
  test(`valid ${platform} receipt passes and generate produces multi-byte UTF-8 fixture`, () => {
    const { content, expected } = generateExpectedFixture(platform);
    assert.equal(expected.schema, EXPECTED_SCHEMA);
    assert.equal(expected.platform, platform);
    assert.ok(expected.runNonce.length >= 16);
    assert.ok(content.includes(expected.runNonce));

    const actualBytes = Buffer.byteLength(content, 'utf8');
    assert.ok(actualBytes > content.length, 'generated content must contain multi-byte UTF-8 characters');
    assert.equal(expected.expectedUtf8Bytes, actualBytes);

    const actualSha = createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex');
    assert.equal(expected.expectedSha256Full, actualSha);
    assert.equal(expected.expectedSha256Prefix16, actualSha.slice(0, 16));

    const receipt = buildValidReceipt(expected);
    const summary = validateBehaviorReceipt(expected, receipt);
    assert.equal(summary.ok, true);
    assert.equal(summary.platform, platform);
    assert.equal(summary.runNonce, expected.runNonce);
    assert.equal(summary.utf8Bytes, expected.expectedUtf8Bytes);
    assert.equal(summary.sha256Prefix16, expected.expectedSha256Prefix16);
  });
}

test('stale or different runNonce is rejected', () => {
  const { expected } = generateExpectedFixture('android');
  const receipt = buildValidReceipt(expected);
  receipt.runNonce = 'deadbeef'.repeat(4);

  assert.throws(
    () => validateBehaviorReceipt(expected, receipt),
    /runNonce mismatch/i,
  );
});

test('platform mismatch is rejected', () => {
  const { expected } = generateExpectedFixture('ios');
  const receipt = buildValidReceipt(expected);
  receipt.platform = 'android';

  assert.throws(
    () => validateBehaviorReceipt(expected, receipt),
    /Platform mismatch/i,
  );
});

test('wrong schema, pluginId, or version is rejected', () => {
  const { expected } = generateExpectedFixture('android');

  const badSchema = { ...buildValidReceipt(expected), schema: 'wrong-schema' };
  assert.throws(() => validateBehaviorReceipt(expected, badSchema), /Invalid receipt schema/i);

  const badPlugin = { ...buildValidReceipt(expected), pluginId: 'other-plugin' };
  assert.throws(() => validateBehaviorReceipt(expected, badPlugin), /Invalid pluginId/i);

  const badVersion = { ...buildValidReceipt(expected), version: '1.0.0' };
  assert.throws(() => validateBehaviorReceipt(expected, badVersion), /Invalid version/i);
});

test('wrong utf8Bytes or sha256Prefix16 is rejected in select and read', () => {
  const { expected } = generateExpectedFixture('ios');

  const badSelectBytes = buildValidReceipt(expected);
  badSelectBytes.select.utf8Bytes = expected.expectedUtf8Bytes + 1;
  assert.throws(() => validateBehaviorReceipt(expected, badSelectBytes), /select\.utf8Bytes mismatch/i);

  const badSelectSha = buildValidReceipt(expected);
  badSelectSha.select.sha256Prefix16 = '0000000000000000';
  assert.throws(() => validateBehaviorReceipt(expected, badSelectSha), /select\.sha256Prefix16 mismatch/i);

  const badReadBytes = buildValidReceipt(expected);
  badReadBytes.read.utf8Bytes = expected.expectedUtf8Bytes - 1;
  assert.throws(() => validateBehaviorReceipt(expected, badReadBytes), /read\.utf8Bytes mismatch/i);

  const badReadSha = buildValidReceipt(expected);
  badReadSha.read.sha256Prefix16 = 'ffffffffffffffff';
  assert.throws(() => validateBehaviorReceipt(expected, badReadSha), /read\.sha256Prefix16 mismatch/i);
});

test('cancel with bytes > 0, handleIssued: true, or passed: false is rejected', () => {
  const { expected } = generateExpectedFixture('android');

  const cancelBytes = buildValidReceipt(expected);
  cancelBytes.cancel.bytes = 12;
  assert.throws(() => validateBehaviorReceipt(expected, cancelBytes), /cancel\.bytes must be 0/i);

  const cancelHandle = buildValidReceipt(expected);
  cancelHandle.cancel.handleIssued = true;
  assert.throws(() => validateBehaviorReceipt(expected, cancelHandle), /cancel\.handleIssued must be false/i);

  const cancelNotPassed = buildValidReceipt(expected);
  cancelNotPassed.cancel.passed = false;
  assert.throws(() => validateBehaviorReceipt(expected, cancelNotPassed), /cancel\.passed must be true/i);
});

test('non-opaque handle or handle containing raw filesystem path is rejected', () => {
  const { expected } = generateExpectedFixture('android');

  const forbiddenHandles = [
    'content://com.android.providers.downloads.documents/document/1',
    '/sdcard/Download/test.txt',
    'file:///var/mobile/Containers/Data/Application/test.txt',
    '/Users/tester/Documents/test.txt',
    '/tmp/test.txt',
    'aiapp-file-ref://',
    'aiapp-file-ref:///sdcard/Download/test.txt',
    'aiapp-file-ref:///var/mobile/test.txt',
    'aiapp-file-ref://content://provider/1',
  ];

  for (const badHandle of forbiddenHandles) {
    const receipt = buildValidReceipt(expected);
    receipt.select.handle = badHandle;
    assert.throws(
      () => validateBehaviorReceipt(expected, receipt),
      /select\.handle/,
      `Expected handle "${badHandle}" to be rejected`,
    );
  }
});

test('missing handle_released post-release reread denial or unauth failure is rejected', () => {
  const { expected } = generateExpectedFixture('ios');

  const badRereadCode = buildValidReceipt(expected);
  badRereadCode.release.rereadCode = 'unexpected_ok';
  assert.throws(() => validateBehaviorReceipt(expected, badRereadCode), /release\.rereadCode/i);

  const notReleased = buildValidReceipt(expected);
  notReleased.release.released = false;
  assert.throws(() => validateBehaviorReceipt(expected, notReleased), /release\.released/i);

  const badUnauthPath = buildValidReceipt(expected);
  badUnauthPath.unauth.pathDenied = false;
  assert.throws(() => validateBehaviorReceipt(expected, badUnauthPath), /unauth\.pathDenied/i);

  const badUnauthHandle = buildValidReceipt(expected);
  badUnauthHandle.unauth.handleDenied = false;
  assert.throws(() => validateBehaviorReceipt(expected, badUnauthHandle), /unauth\.handleDenied/i);
});

test('CLI generate and validate end-to-end (pass and fail exit codes)', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'aiapp-mobile-receipt-test-'));
  try {
    const outFile = join(tempDir, 'input.txt');
    const outExpected = join(tempDir, 'expected.json');
    const receiptPath = join(tempDir, 'receipt.json');

    const genOutput = execFileSync(
      'pnpm',
      [
        'exec',
        'tsx',
        CLI_SCRIPT,
        'generate',
        '--platform',
        'android',
        '--out-file',
        outFile,
        '--out-expected',
        outExpected,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const genJson = JSON.parse(genOutput.trim()) as { ok: boolean; runNonce: string };
    assert.equal(genJson.ok, true);

    const expected = JSON.parse(readFileSync(outExpected, 'utf8')) as ExpectedFixture;
    const fileBytes = readFileSync(outFile);
    assert.equal(fileBytes.byteLength, expected.expectedUtf8Bytes);

    const validReceipt = buildValidReceipt(expected);
    writeFileSync(receiptPath, JSON.stringify(validReceipt, null, 2), 'utf8');

    const valOutput = execFileSync(
      'pnpm',
      [
        'exec',
        'tsx',
        CLI_SCRIPT,
        'validate',
        '--expected',
        outExpected,
        '--receipt',
        receiptPath,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    const valJson = JSON.parse(valOutput.trim()) as { ok: boolean; runNonce: string };
    assert.equal(valJson.ok, true);
    assert.equal(valJson.runNonce, expected.runNonce);

    const staleReceipt = { ...validReceipt, runNonce: '0000000000000000' };
    writeFileSync(receiptPath, JSON.stringify(staleReceipt, null, 2), 'utf8');

    const failRun = spawnSync(
      'pnpm',
      [
        'exec',
        'tsx',
        CLI_SCRIPT,
        'validate',
        '--expected',
        outExpected,
        '--receipt',
        receiptPath,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.notEqual(failRun.status, 0);
    assert.match(failRun.stderr, /runNonce mismatch/i);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('iOS receipt requires targetBundleId, ready.passed, and sha256Full in select and read', () => {
  const { expected } = generateExpectedFixture('ios');

  const badBundle = buildValidReceipt(expected);
  badBundle.targetBundleId = 'com.example.other';
  assert.throws(() => validateBehaviorReceipt(expected, badBundle), /targetBundleId/i);

  const notReady = buildValidReceipt(expected);
  notReady.ready = { passed: false };
  assert.throws(() => validateBehaviorReceipt(expected, notReady), /ready\.passed/i);

  const missingSelectSha = buildValidReceipt(expected);
  delete missingSelectSha.select.sha256Full;
  assert.throws(() => validateBehaviorReceipt(expected, missingSelectSha), /select\.sha256Full/i);

  const badReadSha = buildValidReceipt(expected);
  badReadSha.read.sha256Full = 'a'.repeat(64);
  assert.throws(() => validateBehaviorReceipt(expected, badReadSha), /read\.sha256Full mismatch/i);
});

test('iOS receipt rejects placeholder/fixed handles and fingerprints', () => {
  const { expected } = generateExpectedFixture('ios');

  const placeholderHandles = [
    'aiapp-file-ref://ios-ui-opaque-session-handle',
    'aiapp-file-ref://dummy-handle',
    'aiapp-file-ref://placeholder-id',
    'aiapp-file-ref://fake-123',
    'aiapp-file-ref://mock-456',
    'aiapp-file-ref://00000000-0000-0000-0000-000000000000',
  ];

  for (const handle of placeholderHandles) {
    const receipt = buildValidReceipt(expected);
    receipt.select.handle = handle;
    assert.throws(
      () => validateBehaviorReceipt(expected, receipt),
      /placeholder/i,
      `Expected placeholder handle "${handle}" to be rejected`,
    );
  }

  const zeroFp = buildValidReceipt(expected);
  zeroFp.select.handleFingerprint = '0000000000000000';
  zeroFp.read.handleFingerprint = '0000000000000000';
  zeroFp.release.handleFingerprint = '0000000000000000';
  zeroFp.release.rereadHandleFingerprint = '0000000000000000';
  assert.throws(() => validateBehaviorReceipt(expected, zeroFp), /placeholder/i);

  const validWithHandle = buildValidReceipt(expected);
  validWithHandle.select.handle = `aiapp-file-ref://8f1c9a2b3d4e5f60`;
  assert.equal(validateBehaviorReceipt(expected, validWithHandle).ok, true);
});

test('iOS receipt requires handleScheme when handle omitted and matching 16-hex fingerprints across lifecycle', () => {
  const { expected } = generateExpectedFixture('ios');

  const badScheme = buildValidReceipt(expected);
  badScheme.select.handleScheme = 'file://';
  assert.throws(() => validateBehaviorReceipt(expected, badScheme), /select\.handleScheme/i);

  const mismatchRead = buildValidReceipt(expected);
  mismatchRead.read.handleFingerprint = '1111222233334444';
  assert.throws(() => validateBehaviorReceipt(expected, mismatchRead), /read\.handleFingerprint mismatch/i);

  const mismatchRelease = buildValidReceipt(expected);
  mismatchRelease.release.handleFingerprint = '1111222233334444';
  assert.throws(() => validateBehaviorReceipt(expected, mismatchRelease), /release\.handleFingerprint mismatch/i);

  const mismatchReread = buildValidReceipt(expected);
  mismatchReread.release.rereadHandleFingerprint = '1111222233334444';
  assert.throws(() => validateBehaviorReceipt(expected, mismatchReread), /release\.rereadHandleFingerprint mismatch/i);
});

test('iOS receipt enforces xcuitest counts and staging.outsideTargetAppContainer', () => {
  const { expected } = generateExpectedFixture('ios');

  const zeroExec = buildValidReceipt(expected);
  zeroExec.xcuitest = { executedTestCount: 0, passedTestCount: 1, failedTestCount: 0, skippedTestCount: 0 };
  assert.throws(() => validateBehaviorReceipt(expected, zeroExec), /xcuitest\.executedTestCount/i);

  const zeroPass = buildValidReceipt(expected);
  zeroPass.xcuitest = { executedTestCount: 1, passedTestCount: 0, failedTestCount: 0, skippedTestCount: 0 };
  assert.throws(() => validateBehaviorReceipt(expected, zeroPass), /xcuitest\.passedTestCount/i);

  const failedTest = buildValidReceipt(expected);
  failedTest.xcuitest = { executedTestCount: 1, passedTestCount: 1, failedTestCount: 1, skippedTestCount: 0 };
  assert.throws(() => validateBehaviorReceipt(expected, failedTest), /xcuitest\.failedTestCount/i);

  const skippedTest = buildValidReceipt(expected);
  skippedTest.xcuitest = { executedTestCount: 1, passedTestCount: 1, failedTestCount: 0, skippedTestCount: 1 };
  assert.throws(() => validateBehaviorReceipt(expected, skippedTest), /xcuitest\.skippedTestCount/i);

  const insideContainer = buildValidReceipt(expected);
  insideContainer.staging = { outsideTargetAppContainer: false };
  assert.throws(() => validateBehaviorReceipt(expected, insideContainer), /staging\.outsideTargetAppContainer/i);
});

test('iOS receipt validates bridgeObservation fingerprints and rereadDeniedCode when present', () => {
  const { expected } = generateExpectedFixture('ios');

  const badBridgeFp = buildValidReceipt(expected);
  assert.ok(badBridgeFp.bridgeObservation);
  badBridgeFp.bridgeObservation.readOkFp = 'deadbeefcafebabe';
  assert.throws(() => validateBehaviorReceipt(expected, badBridgeFp), /bridgeObservation\.readOkFp mismatch/i);

  const badBridgeCode = buildValidReceipt(expected);
  assert.ok(badBridgeCode.bridgeObservation);
  badBridgeCode.bridgeObservation.rereadDeniedCode = 'unexpected_ok';
  assert.throws(() => validateBehaviorReceipt(expected, badBridgeCode), /bridgeObservation\.rereadDeniedCode/i);

  const withoutBridge = buildValidReceipt(expected);
  delete withoutBridge.bridgeObservation;
  assert.equal(validateBehaviorReceipt(expected, withoutBridge).ok, true);
});

test('regression: verbatim archived Android R12 receipt remains valid', () => {
  const archivedAndroidExpected = {
    schema: 'aiapp-mobile-expected-v1',
    platform: 'android',
    runNonce: '92c20683f71a5fa30687d0c14fd44787',
    fileName: 'aiapp-r12-android-92c20683f71a5fa30687d0c14fd44787.txt',
    expectedUtf8Bytes: 68,
    expectedSha256Prefix16: '466bb18c1c921750',
    expectedSha256Full: '466bb18c1c921750bb9ed85ae615e214ec1fb35dcc85ed152f75cf9a7df76e26',
    createdAt: '2026-12-02T05:50:52.032Z',
  };

  const archivedAndroidReceipt = {
    schema: 'aiapp-mobile-behavior-receipt-v1',
    pluginId: 'device-file-reader',
    version: '1.1.0',
    platform: 'android',
    runNonce: '92c20683f71a5fa30687d0c14fd44787',
    cancel: {
      passed: true,
      bytes: 0,
      handleIssued: false,
    },
    select: {
      passed: true,
      handle: 'aiapp-file-ref://f4d2ecfe-567d-4f0c-8c74-732f30bef622',
      utf8Bytes: 68,
      sha256Prefix16: '466bb18c1c921750',
    },
    read: {
      passed: true,
      utf8Bytes: 68,
      sha256Prefix16: '466bb18c1c921750',
    },
    release: {
      passed: true,
      released: true,
      rereadCode: 'handle_released',
    },
    unauth: {
      passed: true,
      pathDenied: true,
      handleDenied: true,
    },
  };

  const summary = validateBehaviorReceipt(archivedAndroidExpected, archivedAndroidReceipt);
  assert.equal(summary.ok, true);
  assert.equal(summary.platform, 'android');
  assert.equal(summary.runNonce, '92c20683f71a5fa30687d0c14fd44787');
  assert.equal(summary.utf8Bytes, 68);
  assert.equal(summary.sha256Prefix16, '466bb18c1c921750');
});
