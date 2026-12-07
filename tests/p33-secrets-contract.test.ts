// P33 Seat 1 — Facet B: Secrets capability contract (unit track).
// - S1: namespace/name grammars are whitelists; malformed identifiers refuse.
// - S2: the surface is write-only — writes return metadata and the module
//   exports no read-back API (export-name scan pins surface non-existence).
// - S3: plaintext is never echoed — every serializable output of every
//   exported function and every error path contains no plaintext fragment
//   (scan-style assertion); the vault retains fingerprints only.
// - S4: masking is deterministic — domain-separated fingerprints are stable
//   for identical material and differ for different material; audit lines are
//   byte-stable.
// - S5: namespaces are isolated — cross-namespace entries are invisible.
import { expect, test } from '@playwright/test';

import { sha256Hex } from '../src/contracts/hash.js';
import {
  createSecretsVault,
  deleteSecret,
  formatSecretAuditLine,
  listSecretMeta,
  parseSecretName,
  parseSecretsNamespace,
  putSecret,
  querySecretMeta,
} from '../src/contracts/secrets.js';
import { ContractError } from '../src/contracts/errors.js';
import * as contractsIndex from '../src/contracts/index.js';
import * as secretsModule from '../src/contracts/secrets.js';

const PLAINTEXT = 'super-secret-PA55w0rd-material';
const FRAGMENT = 'PA55w0rd';

function writeSample(namespace = 'billing', name = 'api-key') {
  const vault = createSecretsVault();
  const meta = putSecret(vault, { namespace, name, plaintext: PLAINTEXT });
  return { vault, meta };
}

test('S1 命名空间正则：白名单语法通过，畸形拒', () => {
  for (const ns of ['a', 'ns1', 'my-ns', 'a-b-c', 'a'.repeat(32)]) {
    expect(parseSecretsNamespace(ns), `应接受 ${JSON.stringify(ns)}`).toBe(ns);
  }
  const bad: unknown[] = [
    '',
    'Abc',
    '1abc',
    '-abc',
    'a_b',
    'a b',
    'a'.repeat(33),
    'ns.name',
    42,
    null,
    undefined,
    ['a'],
  ];
  for (const ns of bad) {
    expect(() => parseSecretsNamespace(ns), `应拒 ${JSON.stringify(ns)}`).toThrow(ContractError);
  }
});

test('S1 secret 名语法：白名单通过，畸形拒', () => {
  for (const name of ['api-key', 'TOKEN_1', 'db.pass', 'A']) {
    expect(parseSecretName(name), `应接受 ${JSON.stringify(name)}`).toBe(name);
  }
  const bad: unknown[] = ['', '.hidden', 'a b', 'k'.repeat(65), 7, null];
  for (const name of bad) {
    expect(() => parseSecretName(name), `应拒 ${JSON.stringify(name)}`).toThrow(ContractError);
  }
});

test('S2 只写面：写入返回恰五字段元信息，无明文，导出面无读回 API', () => {
  const { meta } = writeSample();
  expect(Object.getOwnPropertyNames(meta).sort()).toEqual(
    ['byteLength', 'fingerprint', 'name', 'namespace', 'revision'].sort(),
  );
  expect(meta.namespace).toBe('billing');
  expect(meta.name).toBe('api-key');
  expect(meta.fingerprint).toMatch(/^sha256:[0-9a-f]{12}$/);
  expect(meta.byteLength).toBe(Buffer.byteLength(PLAINTEXT, 'utf8'));
  expect(meta.revision).toBe(1);
  expect(JSON.stringify(meta), '元信息不得含明文').not.toContain(PLAINTEXT);

  const exportNames = Object.getOwnPropertyNames(secretsModule).sort();
  expect(exportNames).toEqual([
    'MAX_SECRET_PLAINTEXT_BYTES',
    'SECRET_NAMESPACE_DESCRIPTION',
    'SECRET_NAMESPACE_PATTERN',
    'SECRET_NAME_DESCRIPTION',
    'SECRET_NAME_PATTERN',
    'createSecretsVault',
    'deleteSecret',
    'formatSecretAuditLine',
    'listSecretMeta',
    'parseSecretName',
    'parseSecretsNamespace',
    'putSecret',
    'querySecretMeta',
  ]);
  const readBack = exportNames.filter((name) => /^(get|read|reveal|decrypt|fetch|open|dump)/.test(name));
  expect(readBack, '不得存在任何读回明文的导出').toEqual([]);
  expect(typeof contractsIndex.putSecret).toBe('function');
  expect(typeof contractsIndex.querySecretMeta).toBe('function');
});

test('S2 校验序钉死：namespace → name → plaintext；明文错误不回显内容', () => {
  const vault = createSecretsVault();
  expect(() => putSecret(vault, { namespace: 'BAD', name: 'BAD NAME', plaintext: PLAINTEXT })).toThrow(
    /namespace/,
  );
  expect(() =>
    putSecret(vault, { namespace: 'ns', name: 'BAD NAME', plaintext: PLAINTEXT }),
  ).toThrow(/name/);

  let caught: unknown;
  try {
    putSecret(vault, { namespace: 'ns', name: 'k', plaintext: 'x'.repeat(4097) });
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ContractError);
  const message = caught instanceof Error ? caught.message : String(caught);
  expect(message).not.toContain('xxxxxxxxxx');

  let empty: unknown;
  try {
    putSecret(vault, { namespace: 'ns', name: 'k', plaintext: '' });
  } catch (err) {
    empty = err;
  }
  expect(empty).toBeInstanceOf(ContractError);
  const emptyMessage = empty instanceof Error ? empty.message : String(empty);
  expect(listSecretMeta(vault, 'ns')).toEqual([]);
  expect(emptyMessage.length).toBeGreaterThan(0);
});

function serialize(value: unknown): string {
  const text = JSON.stringify(value);
  return typeof text === 'string' ? text : 'undefined';
}

test('S3 永不回显明文：所有导出函数的序列化输出均无明文（扫描式断言）', () => {
  const vault = createSecretsVault();
  const meta = putSecret(vault, { namespace: 'billing', name: 'api-key', plaintext: PLAINTEXT });
  putSecret(vault, { namespace: 'billing', name: 'db-pass', plaintext: `${PLAINTEXT}-2` });

  const serializedOutputs: string[] = [
    serialize(meta),
    serialize(listSecretMeta(vault, 'billing')),
    serialize(querySecretMeta(vault, { namespace: 'billing', name: 'api-key' })),
    serialize(querySecretMeta(vault, { namespace: 'billing', name: 'missing' })),
    serialize(deleteSecret(vault, { namespace: 'billing', name: 'db-pass' })),
    serialize(listSecretMeta(vault, 'billing')),
    formatSecretAuditLine(meta),
  ];
  for (const out of serializedOutputs) {
    expect(out, '序列化输出不得含完整明文').not.toContain(PLAINTEXT);
    expect(out, `序列化输出不得含明文片段 ${FRAGMENT}`).not.toContain(FRAGMENT);
  }
});

test('S4 确定性脱敏：同明文同指纹、异明文异指纹，审计行逐字节稳定', () => {
  const vault = createSecretsVault();
  const first = putSecret(vault, { namespace: 'ns', name: 'k', plaintext: PLAINTEXT });
  const rewrite = putSecret(vault, { namespace: 'ns', name: 'k', plaintext: PLAINTEXT });
  const other = putSecret(vault, { namespace: 'ns', name: 'k', plaintext: `${PLAINTEXT}-x` });

  expect(rewrite.fingerprint).toBe(first.fingerprint);
  expect(rewrite.revision).toBe(2);
  expect(other.fingerprint).not.toBe(first.fingerprint);
  expect(other.revision).toBe(3);
  expect(first.fingerprint).not.toContain(FRAGMENT);

  const expectedFp = `sha256:${sha256Hex(`aiapp-secret-fp\u0000ns\u0000k\u0000${PLAINTEXT}`).slice(0, 12)}`;
  expect(first.fingerprint).toBe(expectedFp);

  const line = formatSecretAuditLine(first);
  expect(line).toBe(`ns/k fp=${first.fingerprint} bytes=${first.byteLength} rev=1`);
  expect(formatSecretAuditLine(first)).toBe(line);
  expect(formatSecretAuditLine(other)).toBe(`ns/k fp=${other.fingerprint} bytes=${other.byteLength} rev=3`);
});

test('S5 命名空间隔离：跨 namespace 互不可见，delete 只触本域', () => {
  const vault = createSecretsVault();
  const m1 = putSecret(vault, { namespace: 'ns-1', name: 'shared', plaintext: PLAINTEXT });
  const m2 = putSecret(vault, { namespace: 'ns-2', name: 'shared', plaintext: `${PLAINTEXT}-other` });

  expect(querySecretMeta(vault, { namespace: 'ns-1', name: 'shared' })).toEqual(m1);
  expect(querySecretMeta(vault, { namespace: 'ns-2', name: 'shared' })).toEqual(m2);
  expect(m1.fingerprint).not.toBe(m2.fingerprint);

  const list1 = listSecretMeta(vault, 'ns-1');
  expect(list1).toEqual([m1]);
  expect(JSON.stringify(list1)).not.toContain(m2.fingerprint);

  putSecret(vault, { namespace: 'ns-1', name: 'a-first', plaintext: 'x' });
  const sortedNames = listSecretMeta(vault, 'ns-1').map((meta) => meta.name);
  expect(sortedNames).toEqual(['a-first', 'shared']);

  expect(listSecretMeta(vault, 'empty-ns'), '空 namespace 不得泄漏其他域的条目').toEqual([]);

  expect(deleteSecret(vault, { namespace: 'ns-2', name: 'shared' })).toBe(true);
  expect(querySecretMeta(vault, { namespace: 'ns-2', name: 'shared' })).toBeUndefined();
  expect(querySecretMeta(vault, { namespace: 'ns-1', name: 'shared' })).toEqual(m1);
  expect(deleteSecret(vault, { namespace: 'ns-2', name: 'shared' })).toBe(false);
  expect(querySecretMeta(vault, { namespace: 'ns-1', name: 'missing' })).toBeUndefined();
  expect(() => listSecretMeta(vault, 'BAD_NS')).toThrow(ContractError);
});
