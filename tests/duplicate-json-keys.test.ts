import { expect, test } from '@playwright/test';

import { parseJsonText } from '../src/build/repro-json.js';
import {
  SAFE_JSON_MAX_DEPTH,
  UnsafeJsonError,
  parseSafeJson as parseCoreSafeJson,
} from '../src/contracts/safe-json.js';
import { expectDigest } from '../src/contracts/validate.js';
import { parseSafeJson as parseTauriSafeJson } from '../hosts/tauri/contracts/safe-json.js';
import {
  createHmacSha256SignatureAlgorithm,
  signTauriUpdaterManifest,
  verifyTauriUpdaterManifest,
} from '../hosts/tauri/contracts/updater-manifest.js';
import { parseSafeJson as parseCliSafeJson } from '../scripts/safe-json.mjs';

const duplicateDocuments = [
  { name: 'top-level', raw: '{"field":"first","field":"last"}' },
  { name: 'nested', raw: '{"outer":{"field":"first","field":"last"}}' },
  { name: 'escaped-equivalent', raw: '{"a":"first","\\u0061":"last"}' },
  { name: 'array-object', raw: '[{"field":"first","field":"last"}]' },
] as const;

const parserCases = [
  { name: 'core runtime', parse: (raw: string) => parseCoreSafeJson(raw) },
  { name: 'build input', parse: (raw: string) => parseJsonText(raw, 'work/app.json', 'app declaration') },
  { name: 'Tauri host', parse: (raw: string) => parseTauriSafeJson(raw) },
  { name: 'hosted CLI', parse: (raw: string) => parseCliSafeJson(raw) },
] as const;

function nestedArrays(depth: number): string {
  return '['.repeat(depth) + ']'.repeat(depth);
}

for (const parserCase of parserCases) {
  for (const duplicateDocument of duplicateDocuments) {
    test(`${parserCase.name} rejects ${duplicateDocument.name} duplicate decoded keys`, () => {
      expect(() => parserCase.parse(duplicateDocument.raw)).toThrow(/duplicate JSON object key/i);
    });
  }

  test(`${parserCase.name} keeps duplicate-free JSON values unchanged`, () => {
    expect(parserCase.parse('{"id":"x","items":[1,{"enabled":true}]}')).toEqual({
      id: 'x',
      items: [1, { enabled: true }],
    });
  });
}

test('core Safe JSON keeps forbidden-key rejection and its nesting ceiling', () => {
  for (const raw of ['{"__proto__":{"x":1}}', '{"nested":{"constructor":1}}']) {
    expect(() => parseCoreSafeJson(raw)).toThrow(UnsafeJsonError);
  }
  expect(() => parseCoreSafeJson(nestedArrays(SAFE_JSON_MAX_DEPTH))).not.toThrow();
  expect(() => parseCoreSafeJson(nestedArrays(SAFE_JSON_MAX_DEPTH + 1))).toThrow(UnsafeJsonError);
});

function refusedUnsafeJson(err: unknown): UnsafeJsonError | null {
  return err instanceof UnsafeJsonError ? err : null;
}

test('core Safe JSON names the offending forbidden key on the refusal error', () => {
  let caught: unknown;
  try {
    parseCoreSafeJson('{"nested":{"constructor":1}}');
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(UnsafeJsonError);
  expect(refusedUnsafeJson(caught)?.key).toBe('constructor');
  try {
    parseCoreSafeJson('{"__proto__":{"x":1}}');
  } catch (err) {
    caught = err;
  }
  expect(refusedUnsafeJson(caught)?.key).toBe('__proto__');
  try {
    parseCoreSafeJson(nestedArrays(SAFE_JSON_MAX_DEPTH + 1));
  } catch (err) {
    caught = err;
  }
  expect(refusedUnsafeJson(caught)?.reason).toBe('too-deep');
  expect(refusedUnsafeJson(caught)?.key ?? null).toBeNull();
});

test('a validly signed updater document with a repeated version is refused', () => {
  const algorithm = createHmacSha256SignatureAlgorithm();
  const keystore = { keys: { release: 'scratch-key' } };
  const artifact = {
    name: 'app.tar.gz',
    sha256: expectDigest(`sha256:${'a'.repeat(64)}`, 'artifact.sha256'),
    size: 4096,
  };
  const signed = signTauriUpdaterManifest({
    kind: 'aiapp-tauri-updater-manifest/1',
    version: '1.3.0',
    appProfile: 'desktop',
    artifact,
    keyId: 'release',
    keystore,
    algorithm,
  });
  const duplicateDocument = signed.document.replace(
    '"version":"1.3.0"',
    '"version":"1.2.0","version":"1.3.0"',
  );
  expect(duplicateDocument).not.toBe(signed.document);
  expect(() =>
    verifyTauriUpdaterManifest({ rawDocument: duplicateDocument, keystore, algorithm }),
  ).toThrow(/duplicate JSON object key/i);

  const verified = verifyTauriUpdaterManifest({
    rawDocument: signed.document,
    keystore,
    algorithm,
  });
  expect(verified.manifest).toMatchObject({
    kind: 'aiapp-tauri-updater-manifest/1',
    version: '1.3.0',
    appProfile: 'desktop',
    artifact,
    signature: { keyId: 'release' },
  });
  expect(verified.manifestDigest).toBe(signed.manifestDigest);
});
