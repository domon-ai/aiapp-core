import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  EXPECTED_PLUGIN_ID,
  EXPECTED_PLUGIN_VERSION,
  EXPECTED_REREAD_CODE,
  EXPECTED_SCHEMA,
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
  return {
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
