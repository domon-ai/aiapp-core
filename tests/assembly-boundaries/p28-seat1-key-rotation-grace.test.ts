// P28 Seat 1 — Face A: signing-key rotation grace-period semantics.
//
// P25① B3 already pinned `key-retired` immediate refusal after rotation. This
// suite pins the GRACE-EXPirY family explicitly (SPEC /tmp/p28-seat1/SPEC.md):
// - A1 no grace window: after rotation the retired key's envelopes refuse at
//   once, on every consecutive attempt, with byte-identical verdicts — there
//   is no time-based window that re-admits a retired key.
// - A2 refusal judgment order: the identity verdict (`key-retired` /
//   `key-unknown`) precedes the freshness verdict; a retired-key envelope that
//   also carries a stale generation still answers `key-retired`.
// - A3 mid-rotation residue (new key added, old key not yet retired-listed):
//   the only reachable intermediate shape fail-closes on every path
//   (`key-unknown` for old-key sign/verify), never partial-trust.
// - A4 rotation atomicity: rotation returns a NEW keystore, leaves the input
//   untouched, and appends the previous active key id to `retiredKeyIds`.
// - A5 expiry-determination determinism: no clock reads — verdicts are
//   identical with Date.now randomized and with Date.now throwing.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import { auditAssembledRelease } from '../../src/build/release-audit.js';
import type { AssembledReleaseAuditReport } from '../../src/build/release-audit.js';
import {
  createManifestSigningKeystore,
  rotateManifestSigningKey,
  signAssembledReleaseManifest,
  verifyAssembledReleaseManifestSignature,
} from '../../src/build/manifest-signing.js';
import type { ManifestSigningKeystore } from '../../src/build/manifest-signing.js';
import { ContractError } from '../../src/contracts/errors.js';

interface ReleaseFixture {
  readonly workDir: string;
  readonly report: AssembledReleaseAuditReport;
  cleanup(): void;
}

function writeReleaseFixture(tag: string): ReleaseFixture {
  const workDir = mkdtempSync(path.join(tmpdir(), `p28-seat1-grace-${tag}-`));
  const clientBytes = Buffer.from(`export const client = "${tag}";\n`, 'utf8');
  const clientHex = createHash('sha256').update(clientBytes).digest('hex');
  const indexHtmlBytes = Buffer.from('<!doctype html><html><head></head><body></body></html>', 'utf8');
  const indexHex = createHash('sha256').update(indexHtmlBytes).digest('hex');

  const lock = {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: 'grace-app', environment: 'local', domains: ['http://127.0.0.1:19900'] },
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

  return {
    workDir,
    report: auditAssembledRelease({ workDir }),
    cleanup(): void {
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}

function keystore(activeKeyId: 'k1' | 'k2' | 'k3', retiredKeyIds: readonly string[]): ManifestSigningKeystore {
  return createManifestSigningKeystore({
    activeKeyId,
    keys: { k1: 'secret-one', k2: 'secret-two', k3: 'secret-three' },
    retiredKeyIds,
  });
}

/**
 * Raw verdict probe with zero playwright machinery: playwright's own expect
 * reads the wall clock for its deadline, which would contaminate the
 * clock-sabotage probe. Returns the refusal message, or 'OK' when the
 * verification passed.
 */
function rawVerdict(envelope: unknown, fx: ReleaseFixture, currentGeneration: number, store: ManifestSigningKeystore): string {
  try {
    verify(envelope, fx, currentGeneration, store);
    return 'OK';
  } catch (err) {
    return err instanceof ContractError ? err.message : `UNEXPECTED:${String(err)}`;
  }
}

function verify(envelope: unknown, fx: ReleaseFixture, currentGeneration: number, store: ManifestSigningKeystore): void {
  verifyAssembledReleaseManifestSignature({ envelope, keystore: store, currentGeneration, workDir: fx.workDir });
}

function refusalMessage(action: () => void): string {
  let caught: unknown;
  try {
    action();
  } catch (err) {
    caught = err;
  }
  expect(caught, 'refusals are ContractError').toBeInstanceOf(ContractError);
  return caught instanceof ContractError ? caught.message : '';
}

type ClockPatch = (() => number) | (() => never);

/** Run `body` with Date.now patched, restoring the original afterwards. */
function withClockPatched(patch: ClockPatch, body: () => void): void {
  const original = Date.now;
  Date.now = patch;
  try {
    body();
  } finally {
    Date.now = original;
  }
}

test.describe('P28 Face A1: no grace window after rotation', () => {
  test('the retired key refuses at once, on every consecutive attempt, byte-identically', () => {
    const fx = writeReleaseFixture('no-grace');
    try {
      const envelope = signAssembledReleaseManifest({ report: fx.report, keystore: keystore('k1', []), generation: 3 });
      expect(() => verify(envelope, fx, 3, keystore('k1', []))).not.toThrow();

      const rotated = rotateManifestSigningKey(keystore('k1', []), { nextActiveKeyId: 'k2' });

      const messages: string[] = [];
      for (let attempt = 0; attempt < 6; attempt += 1) {
        messages.push(refusalMessage(() => verify(envelope, fx, 3, rotated)));
      }
      expect(messages[0], 'the very first post-rotation attempt is already key-retired').toContain('key-retired');
      expect(new Set(messages).size, 'every consecutive verdict is byte-identical (no clock window)').toBe(1);
      expect(messages[0]!.toLowerCase()).not.toContain('grace');

      expect(() => verify(signAssembledReleaseManifest({ report: fx.report, keystore: rotated, generation: 3 }), fx, 3, rotated)).not.toThrow();
    } finally {
      fx.cleanup();
    }
  });
});

test.describe('P28 Face A2: refusal judgment order (identity before freshness)', () => {
  test('a retired-key envelope with a stale generation still answers key-retired; an active-key stale envelope answers stale-manifest-generation', () => {
    const fx = writeReleaseFixture('order');
    try {
      const envelope = signAssembledReleaseManifest({ report: fx.report, keystore: keystore('k1', []), generation: 3 });
      const rotated = rotateManifestSigningKey(keystore('k1', []), { nextActiveKeyId: 'k2' });

      expect(
        refusalMessage(() => verify(envelope, fx, 9, rotated)),
        'identity verdict precedes the freshness verdict',
      ).toContain('key-retired');

      const activeStale = signAssembledReleaseManifest({ report: fx.report, keystore: rotated, generation: 3 });
      expect(refusalMessage(() => verify(activeStale, fx, 9, rotated))).toContain('stale-manifest-generation');

      const foreign = signAssembledReleaseManifest({ report: fx.report, keystore: keystore('k1', []), generation: 3 });
      const foreignEnvelope = { ...foreign, signature: { ...foreign.signature, keyId: 'k9' } };
      expect(refusalMessage(() => verify(foreignEnvelope, fx, 3, rotated))).toContain('key-unknown');
    } finally {
      fx.cleanup();
    }
  });
});

test.describe('P28 Face A3: mid-rotation residue fail-closed (new key added, old key not yet retired)', () => {
  test('old-key sign and verify refuse key-unknown; new-key paths work; no partial-trust state', () => {
    const fx = writeReleaseFixture('mid-rotation');
    try {
      const midRotation = keystore('k2', []);
      const oldEnvelope = signAssembledReleaseManifest({ report: fx.report, keystore: keystore('k1', []), generation: 4 });

      expect(
        refusalMessage(() => verify(oldEnvelope, fx, 4, midRotation)),
        'the not-yet-retired former key never verifies once it is not the active key',
      ).toContain('key-unknown');
      expect(
        refusalMessage(() =>
          signAssembledReleaseManifest({ report: fx.report, keystore: midRotation, generation: 4, keyId: 'k1' }),
        ),
        'the not-yet-retired former key never signs',
      ).toContain('key-unknown');
      expect(() =>
        verify(signAssembledReleaseManifest({ report: fx.report, keystore: midRotation, generation: 4 }), fx, 4, midRotation),
      ).not.toThrow();
    } finally {
      fx.cleanup();
    }
  });
});

test.describe('P28 Face A4: rotation is atomic and leaves the input keystore untouched', () => {
  test('rotation returns a new keystore, mutates nothing, appends the previous active id to retired', () => {
    const fx = writeReleaseFixture('atomic');
    try {
      const base = keystore('k1', []);
      const before = JSON.stringify(base);
      const oldEnvelope = signAssembledReleaseManifest({ report: fx.report, keystore: base, generation: 5 });

      const rotated = rotateManifestSigningKey(base, { nextActiveKeyId: 'k2' });

      expect(JSON.stringify(base), 'the input keystore object is unchanged').toBe(before);
      expect(rotated).not.toBe(base);
      expect(rotated.activeKeyId).toBe('k2');
      expect(rotated.retiredKeyIds).toEqual(['k1']);
      expect(JSON.stringify(rotated.keys)).toBe(JSON.stringify(base.keys));

      expect(() => verify(oldEnvelope, fx, 5, base)).not.toThrow();
      expect(refusalMessage(() => verify(oldEnvelope, fx, 5, rotated))).toContain('key-retired');

      const twice = rotateManifestSigningKey(rotated, { nextActiveKeyId: 'k3' });
      expect(twice.retiredKeyIds).toEqual(['k1', 'k2']);
    } finally {
      fx.cleanup();
    }
  });
});

test.describe('P28 Face A5: expiry determination is clock-free (no drift from read order)', () => {
  test('refusal verdicts are identical with Date.now randomized and with Date.now throwing', () => {
    const fx = writeReleaseFixture('clock');
    try {
      const rotated = rotateManifestSigningKey(keystore('k1', []), { nextActiveKeyId: 'k2' });
      const retiredEnvelope = signAssembledReleaseManifest({ report: fx.report, keystore: keystore('k1', []), generation: 6 });
      const staleEnvelope = signAssembledReleaseManifest({ report: fx.report, keystore: rotated, generation: 6 });
      const foreignEnvelope = signAssembledReleaseManifest({ report: fx.report, keystore: keystore('k1', []), generation: 6 });
      const foreignShape = { ...foreignEnvelope, signature: { ...foreignEnvelope.signature, keyId: 'k9' } };

      const verdicts: string[] = [
        rawVerdict(retiredEnvelope, fx, 6, rotated),
        rawVerdict(staleEnvelope, fx, 9, rotated),
        rawVerdict(foreignShape, fx, 6, rotated),
      ];

      withClockPatched(() => Math.floor(Math.random() * 1_000_000), () => {
        for (let attempt = 0; attempt < 8; attempt += 1) {
          verdicts.push(rawVerdict(retiredEnvelope, fx, 6, rotated));
          verdicts.push(rawVerdict(staleEnvelope, fx, 9, rotated));
          verdicts.push(rawVerdict(foreignShape, fx, 6, rotated));
        }
      });

      let clockFreeRotation = '';
      withClockPatched((): never => {
        throw new Error('clock reads are forbidden during determination');
      }, () => {
        verdicts.push(rawVerdict(retiredEnvelope, fx, 6, rotated));
        verdicts.push(rawVerdict(staleEnvelope, fx, 9, rotated));
        verdicts.push(rawVerdict(foreignShape, fx, 6, rotated));
        clockFreeRotation = rotateManifestSigningKey(rotated, { nextActiveKeyId: 'k3' }).retiredKeyIds.join(',');
      });

      const retired = verdicts.filter((v) => v.includes('key-retired'));
      const stale = verdicts.filter((v) => v.includes('stale-manifest-generation'));
      const foreign = verdicts.filter((v) => v.includes('key-unknown'));
      expect(retired.length, 'key-retired decided on every attempt').toBe(10);
      expect(stale.length, 'stale-manifest-generation decided on every attempt').toBe(10);
      expect(foreign.length, 'key-unknown decided on every attempt').toBe(10);
      expect(new Set(retired).size, 'key-retired verdict byte-identical across clock regimes').toBe(1);
      expect(new Set(stale).size, 'stale verdict byte-identical across clock regimes').toBe(1);
      expect(new Set(foreign).size, 'key-unknown verdict byte-identical across clock regimes').toBe(1);
      expect(clockFreeRotation, 'rotation itself is clock-free').toBe('k1,k2');
    } finally {
      fx.cleanup();
    }
  });
});
