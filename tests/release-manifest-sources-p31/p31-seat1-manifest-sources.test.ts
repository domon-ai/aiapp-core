/**
 * P31 Seat 1 — multi-source release manifest cross-validation boundaries.
 *
 * The same release is distributed through several independent sources
 * (dual-origin / multi-provider mirrors). Each source publishes a signed
 * manifest envelope whose MAC binds {kind, sourceId, releaseId,
 * manifestDigest} under that source's own key, so a signature is bound to the
 * declaring source AND to the exact canonical manifest content it carries.
 *
 * A. source-signature consistency: every envelope verifies under its declared
 *    source key only — splicing source A's signature into source B's envelope,
 *    swapping a manifest under a fixed signature, or computing B's MAC with
 *    A's secret all refuse (`source-key-mismatch` / `source-unknown` /
 *    `signature-mismatch`); fewer than two sources or a duplicated sourceId
 *    refuse (multi-source means multi-source).
 * B. digest consistency: the same artifact declared with different digests by
 *    two sources fails closed naming the role and BOTH digest values; digests
 *    are comparable across serialization key order (canonicalJson), artifact
 *    array order (role-keyed sets) and capability order (sets).
 * C. conflict fail-closed: releaseId divergence, version drift, capability
 *    conflicts and any same-field-different-value divergence refuse the
 *    assembly (never merge); detection is deterministic — swapping the input
 *    order of the sources yields byte-identical error messages.
 */
import { createHmac } from 'node:crypto';

import { expect, test } from '@playwright/test';

import { ContractError } from '../../src/contracts/errors.js';
import { canonicalJson, digestOfJson } from '../../src/contracts/hash.js';
import {
  assembleMultiSourceReleaseManifest,
  canonicalReleaseManifestAgreementDigest,
  createReleaseManifestKeystore,
  crossVerifyReleaseManifestContents,
  RELEASE_MANIFEST_SOURCE_ENVELOPE_KIND,
  signReleaseSourceManifest,
  verifyReleaseSourceSignature,
} from '../../src/contracts/release-manifest-sources.js';
import type {
  Digest,
} from '../../src/contracts/types.js';
import type {
  ReleaseManifestKeystore,
  ReleaseSourceManifestEnvelope,
} from '../../src/contracts/release-manifest-sources.js';
import {
  admitMultiSourceReleaseManifest,
  tryAdmitMultiSourceReleaseManifest,
} from '../../src/control/release-sources.js';

const RELEASE_ID: Digest = `sha256:${'7a'.repeat(32)}`;
const DIGEST_INDEX: Digest = `sha256:${'aa'.repeat(32)}`;
const DIGEST_SCRIPT: Digest = `sha256:${'bb'.repeat(32)}`;

const SOURCE_A = 'origin-a';
const SOURCE_B = 'origin-b';
const SECRET_A = 'p31-secret-origin-a';
const SECRET_B = 'p31-secret-origin-b';

function baseManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    releaseId: RELEASE_ID,
    version: '1.2.3',
    artifacts: [
      { role: 'index-html', digest: DIGEST_INDEX },
      { role: 'client-script', digest: DIGEST_SCRIPT },
    ],
    capabilities: ['/host/status', '/service/gateway'],
    ...overrides,
  };
}

function makeKeystore(): ReleaseManifestKeystore {
  return createReleaseManifestKeystore({ keys: { [SOURCE_A]: SECRET_A, [SOURCE_B]: SECRET_B } });
}

function envelopeFor(
  keystore: ReleaseManifestKeystore,
  sourceId: string,
  manifest: unknown,
  releaseId: Digest = RELEASE_ID,
): ReleaseSourceManifestEnvelope {
  return signReleaseSourceManifest({ sourceId, releaseId, manifest, keystore });
}

function captureError(fn: () => unknown): Error {
  try {
    fn();
  } catch (err) {
    if (err instanceof Error) return err;
    return new Error(String(err));
  }
  throw new Error('expected the call to throw, but it returned normally');
}

function expectContractError(fn: () => unknown, messageParts: readonly string[]): ContractError {
  const error = captureError(fn);
  if (!(error instanceof ContractError)) {
    throw new Error(`expected a ContractError, got ${error.constructor.name}: ${error.message}`);
  }
  for (const part of messageParts) {
    expect(
      error.message.includes(part),
      `expected error message to include ${JSON.stringify(part)}, got: ${error.message}`,
    ).toBe(true);
  }
  return error;
}

function hmacWithSecret(secret: string, binding: string): string {
  return createHmac('sha256', secret).update(binding, 'utf8').digest('base64url');
}

test.describe('P31 Seat 1: 多源 release manifest 校验', () => {
  test.describe.configure({ mode: 'serial' });

  test('happy path: two sources with the same logical manifest (different key/array order) assemble into one frozen agreement', () => {
    const keystore = makeKeystore();
    const plain = baseManifest();
    const reordered = {
      capabilities: ['/service/gateway', '/host/status'],
      artifacts: [
        { role: 'client-script', digest: DIGEST_SCRIPT },
        { role: 'index-html', digest: DIGEST_INDEX },
      ],
      version: '1.2.3',
      releaseId: RELEASE_ID,
    };
    expect(canonicalReleaseManifestAgreementDigest(plain)).toBe(canonicalReleaseManifestAgreementDigest(reordered));

    const assembled = assembleMultiSourceReleaseManifest({
      envelopes: [envelopeFor(keystore, SOURCE_A, plain), envelopeFor(keystore, SOURCE_B, reordered)],
      keystore,
    });
    expect(assembled.releaseId).toBe(RELEASE_ID);
    expect(assembled.manifestDigest).toBe(canonicalReleaseManifestAgreementDigest(plain));
    expect(assembled.manifestDigest).toBe(canonicalReleaseManifestAgreementDigest(reordered));
    expect(canonicalReleaseManifestAgreementDigest(assembled.manifest)).toBe(assembled.manifestDigest);
    expect(assembled.sources.map((source) => source.sourceId)).toEqual([SOURCE_A, SOURCE_B]);
    expect(Object.isFrozen(assembled)).toBe(true);
    expect(Object.isFrozen(assembled.manifest)).toBe(true);
    expect(Object.isFrozen(assembled.sources)).toBe(true);
    expect(Object.isFrozen(assembled.sources[0])).toBe(true);
    const agreedManifest = assembled.manifest as Record<string, unknown>;
    expect(Object.isFrozen(agreedManifest['artifacts'])).toBe(true);
  });

  test('A3: source A signature cannot verify source B envelope (spliced mac across identical manifests)', () => {
    const keystore = makeKeystore();
    const manifest = baseManifest();
    const envA = envelopeFor(keystore, SOURCE_A, manifest);
    const envB = envelopeFor(keystore, SOURCE_B, manifest);
    const spliced: ReleaseSourceManifestEnvelope = { ...envB, signature: { keyId: SOURCE_B, mac: envA.signature.mac } };

    expectContractError(
      () => verifyReleaseSourceSignature({ envelope: spliced, keystore }),
      ['(signature-mismatch)', SOURCE_B],
    );
    expectContractError(
      () => assembleMultiSourceReleaseManifest({ envelopes: [envA, spliced], keystore }),
      ['(signature-mismatch)', SOURCE_B],
    );
  });

  test('A3: swapping the manifest under a fixed signature breaks the content binding', () => {
    const keystore = makeKeystore();
    const signedTampered = envelopeFor(keystore, SOURCE_A, baseManifest({ version: '9.9.9' }));
    const swapped: ReleaseSourceManifestEnvelope = { ...signedTampered, manifest: baseManifest() };

    expectContractError(
      () => verifyReleaseSourceSignature({ envelope: swapped, keystore }),
      ['(signature-mismatch)', SOURCE_A],
    );
  });

  test('A3: B-source MAC computed with A-source secret refuses', () => {
    const keystore = makeKeystore();
    const manifest = baseManifest();
    const envB = envelopeFor(keystore, SOURCE_B, manifest);
    const binding = canonicalJson({
      kind: RELEASE_MANIFEST_SOURCE_ENVELOPE_KIND,
      sourceId: SOURCE_B,
      releaseId: RELEASE_ID,
      manifestDigest: digestOfJson(manifest),
    });
    const forgedMac = hmacWithSecret(SECRET_A, binding);
    expect(forgedMac).not.toBe(envB.signature.mac);
    const forged: ReleaseSourceManifestEnvelope = { ...envB, signature: { keyId: SOURCE_B, mac: forgedMac } };
    expectContractError(
      () => verifyReleaseSourceSignature({ envelope: forged, keystore }),
      ['(signature-mismatch)', SOURCE_B],
    );
  });

  test('A3: a shared secret across sources cannot cross-verify — the binding carries the declaring sourceId', () => {
    const shared = 'p31-shared-secret';
    const keystore = createReleaseManifestKeystore({ keys: { [SOURCE_A]: shared, [SOURCE_B]: shared } });
    const manifest = baseManifest();
    const envA = envelopeFor(keystore, SOURCE_A, manifest);
    const envB = envelopeFor(keystore, SOURCE_B, manifest);
    const spliced: ReleaseSourceManifestEnvelope = { ...envB, signature: { keyId: SOURCE_B, mac: envA.signature.mac } };
    expectContractError(
      () => verifyReleaseSourceSignature({ envelope: spliced, keystore }),
      ['(signature-mismatch)', SOURCE_B],
    );
  });

  test('A2: signature.keyId must equal envelope.sourceId (source-key-mismatch), unknown source refuses (source-unknown)', () => {
    const keystore = makeKeystore();
    const manifest = baseManifest();
    const envB = envelopeFor(keystore, SOURCE_B, manifest);
    const keySwapped: ReleaseSourceManifestEnvelope = { ...envB, signature: { keyId: SOURCE_A, mac: envB.signature.mac } };
    expectContractError(
      () => verifyReleaseSourceSignature({ envelope: keySwapped, keystore }),
      ['(source-key-mismatch)', SOURCE_B, SOURCE_A],
    );
    expectContractError(
      () =>
        assembleMultiSourceReleaseManifest({ envelopes: [envelopeFor(keystore, SOURCE_A, manifest), keySwapped], keystore }),
      ['(source-key-mismatch)'],
    );

    const ghostKeystore = createReleaseManifestKeystore({ keys: { [SOURCE_A]: SECRET_A } });
    const ghost = envelopeFor(makeKeystore(), SOURCE_B, manifest);
    expectContractError(
      () => verifyReleaseSourceSignature({ envelope: ghost, keystore: ghostKeystore }),
      ['(source-unknown)', SOURCE_B],
    );
  });

  test('A4: same release, one source re-signed an older manifest digest but ships the agreed manifest — signature inconsistency refuses', () => {
    const keystore = makeKeystore();
    const agreed = baseManifest();
    const staleSigned = envelopeFor(keystore, SOURCE_B, baseManifest({ version: '1.2.2' }));
    const carryingAgreed: ReleaseSourceManifestEnvelope = { ...staleSigned, manifest: agreed };

    const envA = envelopeFor(keystore, SOURCE_A, agreed);
    expectContractError(
      () => assembleMultiSourceReleaseManifest({ envelopes: [envA, carryingAgreed], keystore }),
      ['(signature-mismatch)', SOURCE_B],
    );
  });

  test('A5: fewer than two sources refuses; duplicated sourceId refuses', () => {
    const keystore = makeKeystore();
    const manifest = baseManifest();
    const envA = envelopeFor(keystore, SOURCE_A, manifest);
    expectContractError(
      () => assembleMultiSourceReleaseManifest({ envelopes: [envA], keystore }),
      ['(insufficient-sources)'],
    );
    expectContractError(
      () => assembleMultiSourceReleaseManifest({ envelopes: [envA, envA], keystore }),
      ['(duplicate-source)', SOURCE_A],
    );
  });

  test('A1: signing is source-bound (keyId must equal sourceId, unknown source refuses) and keystore parsing is strict', () => {
    const keystore = makeKeystore();
    expectContractError(
      () =>
        signReleaseSourceManifest({
          sourceId: SOURCE_A,
          releaseId: RELEASE_ID,
          manifest: baseManifest(),
          keystore,
          keyId: SOURCE_B,
        }),
      ['(source-key-mismatch)', SOURCE_A, SOURCE_B],
    );
    expectContractError(
      () => signReleaseSourceManifest({ sourceId: 'origin-ghost', releaseId: RELEASE_ID, manifest: baseManifest(), keystore }),
      ['(source-unknown)', 'origin-ghost'],
    );
    expectContractError(() => createReleaseManifestKeystore({ keys: {} }), ['keystore']);
    expectContractError(() => createReleaseManifestKeystore({ keys: { [SOURCE_A]: '' } }), ['keystore', SOURCE_A]);
    expectContractError(() => createReleaseManifestKeystore({ keys: { 'bad id!': SECRET_A } }), ['keystore', 'bad id!']);
    expectContractError(() => createReleaseManifestKeystore({ keys: { [SOURCE_A]: SECRET_A }, extra: 1 }), ['keystore', 'extra']);
    expectContractError(() => createReleaseManifestKeystore('nope'), ['keystore']);
  });

  test('malformed envelopes refuse before any cross-check', () => {
    const keystore = makeKeystore();
    const manifest = baseManifest();
    const envA = envelopeFor(keystore, SOURCE_A, manifest);
    const envB = envelopeFor(keystore, SOURCE_B, manifest);

    expectContractError(
      () => assembleMultiSourceReleaseManifest({ envelopes: [{ ...envA, kind: 'other/1' }, envB], keystore }),
      ['(malformed-envelope)', RELEASE_MANIFEST_SOURCE_ENVELOPE_KIND],
    );
    expectContractError(
      () => assembleMultiSourceReleaseManifest({ envelopes: [{ ...envA, sourceId: 'not ok' }, envB], keystore }),
      ['(malformed-envelope)'],
    );
    expectContractError(
      () => assembleMultiSourceReleaseManifest({ envelopes: [{ ...envA, releaseId: 'deadbeef' }, envB], keystore }),
      ['(malformed-envelope)'],
    );
    expectContractError(
      () =>
        assembleMultiSourceReleaseManifest({
          envelopes: [{ ...envA, manifest: { deep: { value: BigInt(1) } } }, envB],
          keystore,
        }),
      ['(malformed-envelope)', 'manifest'],
    );
    expectContractError(
      () =>
        assembleMultiSourceReleaseManifest({
          envelopes: [envA, { ...envB, signature: { ...envB.signature, mac: 'short' } }],
          keystore,
        }),
      ['(malformed-envelope)'],
    );
    expectContractError(
      () => assembleMultiSourceReleaseManifest({ envelopes: [envA, { ...envB, unexpected: true }], keystore }),
      ['(malformed-envelope)', 'unexpected'],
    );
    expectContractError(
      () =>
        assembleMultiSourceReleaseManifest({
          envelopes: [{ ...envA, releaseId: `sha256:${'ab'.repeat(32)}` }, envB],
          keystore,
        }),
      ['(release-id-conflict)'],
    );
    const shiftedRelease: Digest = `sha256:${'ab'.repeat(32)}`;
    expectContractError(
      () =>
        assembleMultiSourceReleaseManifest({
          envelopes: [
            envelopeFor(keystore, SOURCE_A, manifest, shiftedRelease),
            envelopeFor(keystore, SOURCE_B, manifest, shiftedRelease),
          ],
          keystore,
        }),
      ['(malformed-envelope)', 'releaseId', 'manifest'],
    );
  });

  test('B1: artifact digest mismatch between two sources names the role and BOTH digest values, independent of input order', () => {
    const manifestA = baseManifest();
    const otherScript: Digest = `sha256:${'dd'.repeat(32)}`;
    const manifestB = baseManifest({
      artifacts: [
        { role: 'index-html', digest: DIGEST_INDEX },
        { role: 'client-script', digest: otherScript },
      ],
    });
    const envA = envelopeFor(makeKeystore(), SOURCE_A, manifestA);
    const envB = envelopeFor(makeKeystore(), SOURCE_B, manifestB);

    const ab = expectContractError(
      () =>
        crossVerifyReleaseManifestContents({
          manifests: [
            { sourceId: SOURCE_A, manifest: manifestA },
            { sourceId: SOURCE_B, manifest: manifestB },
          ],
        }),
      ['artifact digest mismatch', 'client-script', DIGEST_SCRIPT, otherScript, SOURCE_A, SOURCE_B],
    );
    const ba = expectContractError(
      () =>
        crossVerifyReleaseManifestContents({
          manifests: [
            { sourceId: SOURCE_B, manifest: manifestB },
            { sourceId: SOURCE_A, manifest: manifestA },
          ],
        }),
      ['artifact digest mismatch', 'client-script', DIGEST_SCRIPT, otherScript, SOURCE_A, SOURCE_B],
    );
    expect(ba.message).toBe(ab.message);

    const keystore = makeKeystore();
    expectContractError(
      () => assembleMultiSourceReleaseManifest({ envelopes: [envA, envB], keystore }),
      ['(manifest-conflict)', 'artifact digest mismatch', 'client-script'],
    );
  });

  test('B2/B3: agreement digest comparability is key-order and array/capability order independent', () => {
    const reordered = {
      capabilities: ['/service/gateway', '/host/status'],
      artifacts: [
        { digest: DIGEST_SCRIPT, role: 'client-script' },
        { digest: DIGEST_INDEX, role: 'index-html' },
      ],
      version: '1.2.3',
      releaseId: RELEASE_ID,
    };
    const plain = baseManifest();
    expect(canonicalReleaseManifestAgreementDigest(plain)).toBe(canonicalReleaseManifestAgreementDigest(reordered));
    const result = crossVerifyReleaseManifestContents({
      manifests: [
        { sourceId: SOURCE_B, manifest: reordered },
        { sourceId: SOURCE_A, manifest: plain },
      ],
    });
    expect(result.manifestDigest).toBe(canonicalReleaseManifestAgreementDigest(plain));
    expect(result.manifestDigest).toBe(canonicalReleaseManifestAgreementDigest(reordered));
  });

  test('B3: artifact role set differences and B4 duplicate roles refuse with named sources', () => {
    const missingRole = baseManifest({
      artifacts: [{ role: 'index-html', digest: DIGEST_INDEX }],
    });
    const full = baseManifest();
    const ab = expectContractError(
      () =>
        crossVerifyReleaseManifestContents({
          manifests: [
            { sourceId: SOURCE_A, manifest: full },
            { sourceId: SOURCE_B, manifest: missingRole },
          ],
        }),
      ['client-script', SOURCE_A, SOURCE_B],
    );
    const ba = expectContractError(
      () =>
        crossVerifyReleaseManifestContents({
          manifests: [
            { sourceId: SOURCE_B, manifest: missingRole },
            { sourceId: SOURCE_A, manifest: full },
          ],
        }),
      ['client-script', SOURCE_A, SOURCE_B],
    );
    expect(ba.message).toBe(ab.message);

    expectContractError(
      () =>
        crossVerifyReleaseManifestContents({
          manifests: [
            { sourceId: SOURCE_A, manifest: baseManifest() },
            {
              sourceId: SOURCE_B,
              manifest: baseManifest({
                artifacts: [
                  { role: 'index-html', digest: DIGEST_INDEX },
                  { role: 'index-html', digest: DIGEST_SCRIPT },
                ],
              }),
            },
          ],
        }),
      ['duplicate artifact role', 'index-html', SOURCE_B],
    );
  });

  test('C4: envelope-level releaseId divergence refuses first, naming both sources and both release ids', () => {
    const keystore = makeKeystore();
    const otherRelease: Digest = `sha256:${'7b'.repeat(32)}`;
    const manifestA = baseManifest();
    const manifestB = baseManifest({ releaseId: otherRelease });
    const envA = envelopeFor(keystore, SOURCE_A, manifestA);
    const envB = envelopeFor(keystore, SOURCE_B, manifestB, otherRelease);

    const ab = expectContractError(
      () => assembleMultiSourceReleaseManifest({ envelopes: [envA, envB], keystore }),
      ['(release-id-conflict)', SOURCE_A, SOURCE_B, RELEASE_ID, otherRelease],
    );
    const ba = expectContractError(
      () => assembleMultiSourceReleaseManifest({ envelopes: [envB, envA], keystore }),
      ['(release-id-conflict)', SOURCE_A, SOURCE_B, RELEASE_ID, otherRelease],
    );
    expect(ba.message).toBe(ab.message);
  });

  test('C2: version drift refuses naming both versions, deterministic across input order', () => {
    const manifestA = baseManifest();
    const manifestB = baseManifest({ version: '1.3.0' });
    const ab = expectContractError(
      () =>
        crossVerifyReleaseManifestContents({
          manifests: [
            { sourceId: SOURCE_A, manifest: manifestA },
            { sourceId: SOURCE_B, manifest: manifestB },
          ],
        }),
      ['version drift', SOURCE_A, '1.2.3', SOURCE_B, '1.3.0'],
    );
    const ba = expectContractError(
      () =>
        crossVerifyReleaseManifestContents({
          manifests: [
            { sourceId: SOURCE_B, manifest: manifestB },
            { sourceId: SOURCE_A, manifest: manifestA },
          ],
        }),
      ['version drift', SOURCE_A, '1.2.3', SOURCE_B, '1.3.0'],
    );
    expect(ba.message).toBe(ab.message);
  });

  test('C2: capability conflicts refuse naming the capability and the declaring sides', () => {
    const extraCapability = baseManifest({
      capabilities: ['/host/status', '/service/gateway', '/host/extra'],
    });
    const plain = baseManifest();
    const ab = expectContractError(
      () =>
        crossVerifyReleaseManifestContents({
          manifests: [
            { sourceId: SOURCE_A, manifest: plain },
            { sourceId: SOURCE_B, manifest: extraCapability },
          ],
        }),
      ['capability', '/host/extra', SOURCE_B, SOURCE_A],
    );
    const ba = expectContractError(
      () =>
        crossVerifyReleaseManifestContents({
          manifests: [
            { sourceId: SOURCE_B, manifest: extraCapability },
            { sourceId: SOURCE_A, manifest: plain },
          ],
        }),
      ['capability', '/host/extra', SOURCE_B, SOURCE_A],
    );
    expect(ba.message).toBe(ab.message);
  });

  test('C2: any same-field-different-value divergence (unknown field) refuses via the generic deep comparison', () => {
    const withNotes = { ...baseManifest(), notes: 'mirror-specific annotation' };
    const plain = baseManifest();
    const ab = expectContractError(
      () =>
        crossVerifyReleaseManifestContents({
          manifests: [
            { sourceId: SOURCE_A, manifest: plain },
            { sourceId: SOURCE_B, manifest: withNotes },
          ],
        }),
      ['field conflict at .notes', '"mirror-specific annotation"'],
    );
    const ba = expectContractError(
      () =>
        crossVerifyReleaseManifestContents({
          manifests: [
            { sourceId: SOURCE_B, manifest: withNotes },
            { sourceId: SOURCE_A, manifest: plain },
          ],
        }),
      ['field conflict at .notes', '"mirror-specific annotation"'],
    );
    expect(ba.message).toBe(ab.message);

    const nested = baseManifest({
      artifacts: [
        { role: 'index-html', digest: DIGEST_INDEX, mediaType: 'text/html' },
        { role: 'client-script', digest: DIGEST_SCRIPT, mediaType: 'text/javascript' },
      ],
    });
    const nestedOther = baseManifest({
      artifacts: [
        { role: 'index-html', digest: DIGEST_INDEX, mediaType: 'text/html' },
        { role: 'client-script', digest: DIGEST_SCRIPT, mediaType: 'application/javascript' },
      ],
    });
    expectContractError(
      () =>
        crossVerifyReleaseManifestContents({
          manifests: [
            { sourceId: SOURCE_A, manifest: nested },
            { sourceId: SOURCE_B, manifest: nestedOther },
          ],
        }),
      ['field conflict at .artifacts.client-script.mediaType', '"text/javascript"', '"application/javascript"'],
    );
  });

  test('C1: the gate never merges — every conflict class refuses the whole assembly', () => {
    const keystore = makeKeystore();
    const agreed = baseManifest();
    const conflicts: readonly Record<string, unknown>[] = [
      baseManifest({ version: '2.0.0' }),
      baseManifest({ capabilities: ['/host/status'] }),
      baseManifest({ artifacts: [{ role: 'index-html', digest: `sha256:${'ee'.repeat(32)}` }] }),
      { ...baseManifest(), notes: 1 },
    ];
    for (const conflicting of conflicts) {
      expectContractError(
        () =>
          assembleMultiSourceReleaseManifest({
            envelopes: [envelopeFor(keystore, SOURCE_A, agreed), envelopeFor(keystore, SOURCE_B, conflicting)],
            keystore,
          }),
        ['(manifest-conflict)'],
      );
    }
  });

  test('malformed manifest payloads refuse with named source and path before comparison', () => {
    const missingVersion = { releaseId: RELEASE_ID, artifacts: baseManifest()['artifacts'], capabilities: [] };
    expectContractError(
      () =>
        crossVerifyReleaseManifestContents({
          manifests: [
            { sourceId: SOURCE_A, manifest: missingVersion },
            { sourceId: SOURCE_B, manifest: missingVersion },
          ],
        }),
      ['(malformed-manifest)', SOURCE_A, 'version'],
    );
    expectContractError(
      () =>
        crossVerifyReleaseManifestContents({
          manifests: [
            { sourceId: SOURCE_A, manifest: baseManifest({ artifacts: 'not-an-array' }) },
            { sourceId: SOURCE_B, manifest: baseManifest() },
          ],
        }),
      ['(malformed-manifest)', SOURCE_A, 'artifacts'],
    );
    expectContractError(
      () =>
        crossVerifyReleaseManifestContents({
          manifests: [
            { sourceId: SOURCE_A, manifest: baseManifest() },
            { sourceId: SOURCE_B, manifest: baseManifest({ artifacts: [{ role: 'index-html', digest: 'nope' }] }) },
          ],
        }),
      ['(malformed-manifest)', SOURCE_B, 'digest'],
    );
    expectContractError(
      () =>
        crossVerifyReleaseManifestContents({
          manifests: [
            { sourceId: SOURCE_A, manifest: baseManifest({ capabilities: ['/host/status', '/host/status'] }) },
            { sourceId: SOURCE_B, manifest: baseManifest() },
          ],
        }),
      ['(malformed-manifest)', SOURCE_A, 'capability', '/host/status'],
    );
    expectContractError(
      () =>
        crossVerifyReleaseManifestContents({
          manifests: [
            { sourceId: SOURCE_A, manifest: baseManifest({ releaseId: 'zzz' }) },
            { sourceId: SOURCE_B, manifest: baseManifest() },
          ],
        }),
      ['(malformed-manifest)', SOURCE_A, 'releaseId'],
    );
  });

  test('D: control admission parses the unknown boundary and returns structured refusals', () => {
    const keystoreRaw: unknown = { keys: { [SOURCE_A]: SECRET_A, [SOURCE_B]: SECRET_B } };
    const manifest = baseManifest();
    const envA = envelopeFor(makeKeystore(), SOURCE_A, manifest);
    const envB = envelopeFor(makeKeystore(), SOURCE_B, manifest);

    const admitted = admitMultiSourceReleaseManifest({ envelopes: [envA, envB], keystore: keystoreRaw });
    expect(admitted.releaseId).toBe(RELEASE_ID);
    expect(admitted.sources.map((source) => source.sourceId)).toEqual([SOURCE_A, SOURCE_B]);

    const tried = tryAdmitMultiSourceReleaseManifest({ envelopes: [envA, envB], keystore: keystoreRaw });
    expect(tried.ok).toBe(true);
    if (tried.ok) expect(tried.release.releaseId).toBe(RELEASE_ID);

    const drifting = baseManifest({ version: '3.0.0' });
    const refusedConflict = tryAdmitMultiSourceReleaseManifest({
      envelopes: [envA, envelopeFor(makeKeystore(), SOURCE_B, drifting)],
      keystore: keystoreRaw,
    });
    expect(refusedConflict.ok).toBe(false);
    if (!refusedConflict.ok) {
      expect(refusedConflict.refusal.code).toBe('manifest-conflict');
      expect(refusedConflict.refusal.message).toContain('version drift');
    }

    const otherRelease: Digest = `sha256:${'7c'.repeat(32)}`;
    const refusedRelease = tryAdmitMultiSourceReleaseManifest({
      envelopes: [envA, envelopeFor(makeKeystore(), SOURCE_B, baseManifest({ releaseId: otherRelease }), otherRelease)],
      keystore: keystoreRaw,
    });
    expect(refusedRelease.ok).toBe(false);
    if (!refusedRelease.ok) expect(refusedRelease.refusal.code).toBe('release-id-conflict');

    const singleKeyKeystoreRaw: unknown = { keys: { [SOURCE_A]: SECRET_A } };
    const refusedSignature = tryAdmitMultiSourceReleaseManifest({ envelopes: [envA, envB], keystore: singleKeyKeystoreRaw });
    expect(refusedSignature.ok).toBe(false);
    if (!refusedSignature.ok) expect(refusedSignature.refusal.code).toBe('source-unknown');

    const refusedSingle = tryAdmitMultiSourceReleaseManifest({ envelopes: [envA], keystore: keystoreRaw });
    expect(refusedSingle.ok).toBe(false);
    if (!refusedSingle.ok) expect(refusedSingle.refusal.code).toBe('insufficient-sources');

    const refusedKeystore = tryAdmitMultiSourceReleaseManifest({ envelopes: [envA, envB], keystore: { keys: 'nope' } });
    expect(refusedKeystore.ok).toBe(false);
    if (!refusedKeystore.ok) expect(refusedKeystore.refusal.code).toBe('malformed-keystore');

    expectContractError(
      () => admitMultiSourceReleaseManifest({ envelopes: [envA, envB], keystore: { keys: {} } }),
      ['multi-source release manifest admission refused (malformed-keystore)'],
    );
  });
});
