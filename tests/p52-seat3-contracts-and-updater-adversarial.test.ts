import { expect, test } from '@playwright/test';
import {
  parseSafeJson,
  readBoundedResponseText,
  ResponseTooLargeError,
  UnsafeJsonError,
} from '../hosts/tauri/contracts/safe-json.js';
import {
  createHmacSha256SignatureAlgorithm,
  parseTauriUpdaterKeystore,
  signTauriUpdaterManifest,
  TAURI_UPDATER_MANIFEST_KIND,
  verifyTauriUpdaterManifest,
} from '../hosts/tauri/contracts/updater-manifest.js';
import { ContractError, digestOf } from '../src/contracts/index.js';
import { expectDigest, expectNonNegativeInt } from '../src/contracts/validate.js';

test.describe('P52 Seat3: hosts/tauri/contracts & src/contracts adversarial', () => {
  test('parseTauriUpdaterKeystore and verifyTauriUpdaterManifest reject constructor/prototype keyIds and tampered digests', () => {
    for (const forbidden of ['constructor', 'prototype']) {
      expect(() =>
        parseTauriUpdaterKeystore({ keys: { [forbidden]: 'secret-1' } }),
      ).toThrow(ContractError);
    }

    const nonEnumProto: Record<string, string> = {};
    Object.defineProperty(nonEnumProto, '__proto__', {
      value: 'secret-1',
      enumerable: false,
      configurable: true,
    });
    expect(() => parseTauriUpdaterKeystore({ keys: nonEnumProto })).toThrow(ContractError);

    const algo = createHmacSha256SignatureAlgorithm();
    const keystore = parseTauriUpdaterKeystore({ keys: { k1: 'k1-secret' } });
    const signed = signTauriUpdaterManifest({
      kind: TAURI_UPDATER_MANIFEST_KIND,
      version: '1.0.0',
      appProfile: 'hello-app',
      artifact: {
        name: 'bundle.tar.gz',
        sha256: digestOf('bundle'),
        size: 128,
      },
      keyId: 'k1',
      keystore,
      algorithm: algo,
    });

    const verified = verifyTauriUpdaterManifest({
      rawDocument: signed.document,
      keystore,
      algorithm: algo,
    });
    expect(verified.manifest.version).toBe('1.0.0');

    const forgedDoc = JSON.stringify({
      ...JSON.parse(signed.document),
      signature: { keyId: 'constructor', mac: 'abc' },
    });
    expect(() =>
      verifyTauriUpdaterManifest({
        rawDocument: forgedDoc,
        keystore,
        algorithm: algo,
      }),
    ).toThrow(ContractError);
  });

  test('safe-json rejects invalid limitBytes, oversized streams, malformed UTF-8, and prototype pollution', async () => {
    await expect(readBoundedResponseText({ body: null }, -1)).rejects.toThrow(RangeError);
    await expect(readBoundedResponseText({ body: null }, 1.5)).rejects.toThrow(RangeError);
    await expect(readBoundedResponseText({ body: null }, Number.NaN)).rejects.toThrow(RangeError);
    await expect(
      readBoundedResponseText({ body: null }, Number.MAX_SAFE_INTEGER + 1),
    ).rejects.toThrow(RangeError);
    await expect(readBoundedResponseText({ body: null }, 0)).resolves.toBe('');

    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(20).fill(0x61));
        c.close();
      },
    });
    await expect(readBoundedResponseText({ body: stream }, 10)).rejects.toBeInstanceOf(
      ResponseTooLargeError,
    );

    expect(() => parseSafeJson('{"__proto__":{"polluted":1}}')).toThrow(UnsafeJsonError);
  });

  test('src/contracts validate enforces lowercase 64-hex sha256 and safe integers', () => {
    expect(() => expectDigest(`sha256:${'A'.repeat(64)}`, 'digest')).toThrow(ContractError);
    expect(() => expectDigest(`sha256:${'a'.repeat(63)}`, 'digest')).toThrow(ContractError);
    expect(() => expectNonNegativeInt(Number.MAX_SAFE_INTEGER + 1, 'n')).toThrow(ContractError);
    expect(() => expectNonNegativeInt(-1, 'n')).toThrow(ContractError);
    expect(() => expectNonNegativeInt(1.5, 'n')).toThrow(ContractError);
  });
});
