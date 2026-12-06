// P25 Seat 1 — Facet B: build-manifest signature chain anti-rollback.
// Extends the P24① report hash chain with a keyed signature, freshness
// binding, and signing-key rotation:
// - B1: freshness binding — an envelope is bound to the catalog generation it
//   was signed at; the SAME byte-identical envelope replayed against a newer
//   generation refuses (old valid signature / old valid manifest replay
//   rejected); the freshness label is inside the MAC so replay-by-relabel
//   refuses too.
// - B2: payload binding — the MAC binds the report digest and the payload must
//   re-verify against the LIVE tree (P24① chain); tampering payload or
//   splicing an older report refuses.
// - B3: key rotation — after rotation the retired key can never sign a new
//   manifest, and every envelope signed under the retired (or unknown) key
//   refuses even with a valid MAC.
// - B4: freshness is fail-closed — an unreadable/invalid currentGeneration
//   refuses even a currently-valid envelope.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import {
  auditAssembledRelease,
  type AssembledReleaseAuditReport,
} from '../../src/build/release-audit.js';
import {
  SIGNED_MANIFEST_ENVELOPE_KIND,
  createManifestSigningKeystore,
  rotateManifestSigningKey,
  signAssembledReleaseManifest,
  verifyAssembledReleaseManifestSignature,
} from '../../src/build/manifest-signing.js';
import { ContractError } from '../../src/contracts/errors.js';

interface ReleaseFixture {
  readonly workDir: string;
  readonly report: AssembledReleaseAuditReport;
  cleanup(): void;
}

function writeReleaseFixture(tag: string, clientBody = 'export const client = "c";\n'): ReleaseFixture {
  const workDir = mkdtempSync(path.join(tmpdir(), `p25-seat1-signing-${tag}-`));
  const clientBytes = Buffer.from(clientBody, 'utf8');
  const clientHex = createHash('sha256').update(clientBytes).digest('hex');
  const indexHtmlBytes = Buffer.from(
    `<!doctype html><html><head></head><body></body></html>`,
    'utf8',
  );
  const indexHex = createHash('sha256').update(indexHtmlBytes).digest('hex');

  const lock = {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: 'signing-app', environment: 'local', domains: ['http://127.0.0.1:19900'] },
    plugins: [],
    hostInterfaceVersion: null,
    artifacts: [
      { role: 'client-script', digest: `sha256:${clientHex}`, mediaType: 'text/javascript', byteSize: clientBytes.byteLength },
      { role: 'index-html', digest: `sha256:${indexHex}`, mediaType: 'text/html', byteSize: indexHtmlBytes.byteLength },
    ],
  };

  const artifactsDir = path.join(workDir, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  writeFileSync(path.join(artifactsDir, clientHex), clientBytes);
  writeFileSync(path.join(artifactsDir, indexHex), indexHtmlBytes);
  writeFileSync(path.join(workDir, 'lock.json'), `${JSON.stringify(lock, null, 2)}\n`, 'utf8');

  return { workDir, report: auditAssembledRelease({ workDir }), cleanup() { rmSync(workDir, { recursive: true, force: true }); } };
}

function keystoreK1() {
  return createManifestSigningKeystore({
    activeKeyId: 'k1',
    keys: { k1: 'secret-one', k2: 'secret-two' },
    retiredKeyIds: [],
  });
}

function signedEnvelope(fx: ReleaseFixture, generation: number) {
  return signAssembledReleaseManifest({ report: fx.report, keystore: keystoreK1(), generation });
}

function verifyEnvelope(
  envelope: unknown,
  fx: ReleaseFixture,
  currentGeneration: unknown,
  keystore = keystoreK1(),
): void {
  verifyAssembledReleaseManifestSignature({
    envelope,
    keystore,
    currentGeneration,
    workDir: fx.workDir,
  });
}

function refusalMessage(action: () => void): string {
  try {
    action();
  } catch (err) {
    expect(err, 'refusals are ContractError').toBeInstanceOf(ContractError);
    return err instanceof ContractError ? err.message : '';
  }
  throw new Error('expected the action to refuse');
}

test.describe('P25 Facet B1: freshness binding refuses old-valid-signature replay', () => {
  test('control: an envelope signed at generation N verifies at generation N', () => {
    const fx = writeReleaseFixture('fresh-ok');
    try {
      const envelope = signedEnvelope(fx, 2);
      expect(() => verifyEnvelope(envelope, fx, 2)).not.toThrow();
      expect(envelope.kind).toBe(SIGNED_MANIFEST_ENVELOPE_KIND);
      expect(envelope.signature.keyId).toBe('k1');
      expect(envelope.signature.generation).toBe(2);
    } finally {
      fx.cleanup();
    }
  });

  test('the byte-identical envelope replayed against a newer generation refuses (anti-rollback)', () => {
    const fx = writeReleaseFixture('replay');
    try {
      const envelope = signedEnvelope(fx, 2);
      expect(() => verifyEnvelope(envelope, fx, 2)).not.toThrow();
      const message = refusalMessage(() => verifyEnvelope(envelope, fx, 3));
      expect(message).toContain('stale-manifest-generation');
      expect(() => verifyEnvelope(envelope, fx, 5)).toThrow(/stale-manifest-generation/);
    } finally {
      fx.cleanup();
    }
  });

  test('an envelope whose generation is ahead of the catalog also refuses', () => {
    const fx = writeReleaseFixture('ahead');
    try {
      const envelope = signedEnvelope(fx, 9);
      expect(() => verifyEnvelope(envelope, fx, 2)).toThrow(/stale-manifest-generation/);
    } finally {
      fx.cleanup();
    }
  });

  test('replay-by-relabel: rewriting the generation inside the signature refuses (label is MAC-bound)', () => {
    const fx = writeReleaseFixture('relabel');
    try {
      const envelope = signedEnvelope(fx, 2);
      const relabeled = {
        ...envelope,
        signature: { ...envelope.signature, generation: 3 },
      };
      const message = refusalMessage(() => verifyEnvelope(relabeled, fx, 3));
      expect(message).toContain('signature-mismatch');
    } finally {
      fx.cleanup();
    }
  });
});

test.describe('P25 Facet B2: payload binding (MAC + live-tree chain)', () => {
  test('tampering the payload violations refuses', () => {
    const fx = writeReleaseFixture('tamper-violations');
    try {
      const envelope = signedEnvelope(fx, 1);
      const tampered = {
        ...envelope,
        payload: {
          ...envelope.payload,
          violations: [{ kind: 'undeclared_file', path: 'artifacts/injected' }],
        },
      };
      const message = refusalMessage(() => verifyEnvelope(tampered, fx, 1));
      expect(message.length).toBeGreaterThan(0);
    } finally {
      fx.cleanup();
    }
  });

  test('tampering the payload digest label to a non-sha256 algorithm refuses', () => {
    const fx = writeReleaseFixture('tamper-label');
    try {
      const envelope = signedEnvelope(fx, 1);
      const tampered = {
        ...envelope,
        payload: { ...envelope.payload, digest: 'sha3-256:deadbeef' },
      };
      const message = refusalMessage(() => verifyEnvelope(tampered, fx, 1));
      expect(message.length).toBeGreaterThan(0);
    } finally {
      fx.cleanup();
    }
  });

  test('splicing an OLDER report into a newer envelope refuses (MAC binds the report digest)', () => {
    const old = writeReleaseFixture('splice-old', 'export const client = "old";\n');
    const current = writeReleaseFixture('splice-new', 'export const client = "new";\n');
    try {
      const envelope = signAssembledReleaseManifest({ report: current.report, keystore: keystoreK1(), generation: 2 });
      const spliced = { ...envelope, payload: old.report };
      const message = refusalMessage(() => verifyEnvelope(spliced, old, 2));
      expect(message).toContain('signature-mismatch');
    } finally {
      old.cleanup();
      current.cleanup();
    }
  });

  test('a valid envelope verified against a DIFFERENT live tree refuses', () => {
    const a = writeReleaseFixture('tree-a', 'export const client = "A";\n');
    const b = writeReleaseFixture('tree-b', 'export const client = "B";\n');
    try {
      const envelope = signedEnvelope(a, 1);
      expect(() => verifyEnvelope(envelope, a, 1)).not.toThrow();
      expect(() => verifyEnvelope(envelope, b, 1)).toThrow(ContractError);
    } finally {
      a.cleanup();
      b.cleanup();
    }
  });
});

test.describe('P25 Facet B3: signing-key rotation semantics', () => {
  test('signing a NEW manifest with the retired key refuses (key-retired)', () => {
    const fx = writeReleaseFixture('rotate-sign');
    try {
      const rotated = rotateManifestSigningKey(keystoreK1(), { nextActiveKeyId: 'k2' });
      expect(() =>
        signAssembledReleaseManifest({ report: fx.report, keystore: rotated, generation: 1, keyId: 'k1' }),
      ).toThrow(/key-retired/);
    } finally {
      fx.cleanup();
    }
  });

  test('every envelope signed under the retired key refuses after rotation, even with a valid MAC', () => {
    const fx = writeReleaseFixture('rotate-verify');
    try {
      const envelope = signedEnvelope(fx, 1);
      expect(() => verifyEnvelope(envelope, fx, 1)).not.toThrow();
      const rotated = rotateManifestSigningKey(keystoreK1(), { nextActiveKeyId: 'k2' });
      const message = refusalMessage(() => verifyEnvelope(envelope, fx, 1, rotated));
      expect(message).toContain('key-retired');

      const newEnvelope = signAssembledReleaseManifest({ report: fx.report, keystore: rotated, generation: 1 });
      expect(newEnvelope.signature.keyId).toBe('k2');
      expect(() => verifyEnvelope(newEnvelope, fx, 1, rotated)).not.toThrow();
    } finally {
      fx.cleanup();
    }
  });

  test('an envelope naming an unknown keyId refuses (key-unknown) before any MAC work', () => {
    const fx = writeReleaseFixture('unknown-key');
    try {
      const envelope = signedEnvelope(fx, 1);
      const forged = {
        ...envelope,
        signature: { ...envelope.signature, keyId: 'k9' },
      };
      const message = refusalMessage(() => verifyEnvelope(forged, fx, 1));
      expect(message).toContain('key-unknown');
    } finally {
      fx.cleanup();
    }
  });

  test('rotation refuses an unknown next key, a retired next key, and keeps the old key verifiable until rotated', () => {
    const base = keystoreK1();
    expect(() => rotateManifestSigningKey(base, { nextActiveKeyId: 'k9' })).toThrow(ContractError);
    const once = rotateManifestSigningKey(base, { nextActiveKeyId: 'k2' });
    expect(once.retiredKeyIds).toEqual(['k1']);
    expect(() => rotateManifestSigningKey(once, { nextActiveKeyId: 'k1' })).toThrow(/retired/);
    expect(() => createManifestSigningKeystore({
      activeKeyId: 'k1',
      keys: { k1: 's' },
      retiredKeyIds: ['k1'],
    })).toThrow(ContractError);
    expect(() => createManifestSigningKeystore({
      activeKeyId: 'kX',
      keys: { k1: 's' },
      retiredKeyIds: [],
    })).toThrow(ContractError);
  });
});

test.describe('P25 Facet B4: freshness is fail-closed', () => {
  test('an unreadable or malformed currentGeneration refuses even a valid envelope', () => {
    const fx = writeReleaseFixture('unreadable-gen');
    try {
      const envelope = signedEnvelope(fx, 2);
      const badGenerations: readonly unknown[] = [null, undefined, -1, 1.5, Number.NaN, '2'];
      for (const bad of badGenerations) {
        const message = refusalMessage(() => verifyEnvelope(envelope, fx, bad));
        expect(message, `currentGeneration ${String(bad)} refuses`).toContain('currentGeneration');
      }
    } finally {
      fx.cleanup();
    }
  });

  test('malformed envelopes refuse at the boundary (never TypeError)', () => {
    const fx = writeReleaseFixture('malformed');
    try {
      expect(() => verifyEnvelope(null, fx, 1)).toThrow(ContractError);
      expect(() => verifyEnvelope('nope', fx, 1)).toThrow(ContractError);
      expect(() => verifyEnvelope({ kind: 'other/1', payload: {}, signature: {} }, fx, 1)).toThrow(ContractError);
      const envelope = signedEnvelope(fx, 1);
      expect(() => verifyEnvelope({ ...envelope, signature: { ...envelope.signature, mac: 123 } }, fx, 1)).toThrow(ContractError);
      expect(() => verifyEnvelope({ ...envelope, signature: { ...envelope.signature, generation: 'x' } }, fx, 1)).toThrow(ContractError);
      expect(() => verifyEnvelope({ ...envelope, payload: 'not-the-report' }, fx, 1)).toThrow(ContractError);
    } finally {
      fx.cleanup();
    }
  });
});
