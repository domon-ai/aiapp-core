import { Buffer } from 'node:buffer';
import { generateKeyPairSync, sign } from 'node:crypto';

import { expect, test } from '@playwright/test';

import {
  canonicalTauriUpdaterFeedPayload,
  evaluateUpdaterUpgrade,
  parseTauriUpdaterFeedManifest,
  parseTauriUpdaterFeedManifestJson,
  type TauriUpdaterFeedParseOptions,
  type TauriUpdaterUpgradePolicy,
} from '../hosts/tauri/contracts/updater-feed-manifest.js';
import {
  createHmacSha256SignatureAlgorithm,
  TAURI_UPDATER_MANIFEST_FIELDS,
  TAURI_UPDATER_MANIFEST_KIND,
  signTauriUpdaterManifest,
  verifyTauriUpdaterManifest,
} from '../hosts/tauri/contracts/updater-manifest.js';
import { ContractError } from '../src/contracts/errors.js';
import { expectDigest } from '../src/contracts/validate.js';

const PLATFORM = 'linux-x86_64' as const;
const ALLOWED_ORIGIN = 'https://downloads.example.test';
const ALLOWED_ORIGINS = [ALLOWED_ORIGIN];
const PARSE_OPTIONS: TauriUpdaterFeedParseOptions = { allowedDownloadOrigins: ALLOWED_ORIGINS };

interface PlatformInput {
  readonly url: string;
  readonly sha256: string;
  readonly signature: string;
  readonly byteSize: number;
}

interface ManifestInput {
  readonly schemaVersion: number;
  readonly version: string;
  readonly pubDate: string;
  readonly notes: string;
  readonly platforms: Readonly<Record<string, PlatformInput>>;
}

function manifestInput(overrides: Partial<ManifestInput> = {}): ManifestInput {
  const platform: PlatformInput = {
    url: `${ALLOWED_ORIGIN}/releases/app.tar.gz`,
    sha256: `sha256:${'a'.repeat(64)}`,
    signature: 'AA',
    byteSize: 4096,
  };
  return {
    schemaVersion: 1,
    version: '1.3.0',
    pubDate: '2026-12-10T12:30:45.123Z',
    notes: 'Security and stability update.',
    platforms: { [PLATFORM]: platform },
    ...overrides,
  };
}

function platformEntry(input: ManifestInput): PlatformInput {
  const entry = input.platforms[PLATFORM];
  if (entry === undefined) throw new Error('fixture platform is missing');
  return entry;
}

function encodeSignature(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

async function signedFixture(overrides: Partial<ManifestInput> = {}): Promise<{
  readonly input: ManifestInput;
  readonly manifest: ReturnType<typeof parseTauriUpdaterFeedManifest>;
  readonly policy: TauriUpdaterUpgradePolicy;
}> {
  const pair = generateKeyPairSync('ed25519');
  const publicKeyDer = pair.publicKey.export({ type: 'spki', format: 'der' });
  const publicKey = new Uint8Array(publicKeyDer.subarray(publicKeyDer.byteLength - 32));
  const unsignedInput = manifestInput(overrides);
  const parsedSeed = parseTauriUpdaterFeedManifest(unsignedInput, PARSE_OPTIONS);
  const signature = encodeSignature(
    sign(null, Buffer.from(canonicalTauriUpdaterFeedPayload(parsedSeed), 'utf8'), pair.privateKey),
  );
  const sourceEntry = unsignedInput.platforms[PLATFORM];
  if (sourceEntry === undefined) throw new Error('fixture platform is missing');
  const input: ManifestInput = {
    ...unsignedInput,
    platforms: {
      ...unsignedInput.platforms,
      [PLATFORM]: { ...sourceEntry, signature },
    },
  };
  return {
    input,
    manifest: parseTauriUpdaterFeedManifest(input, PARSE_OPTIONS),
    policy: { allowedDownloadOrigins: ALLOWED_ORIGINS, ed25519PublicKey: publicKey },
  };
}

function decisionReason(decision: Awaited<ReturnType<typeof evaluateUpdaterUpgrade>>): string | undefined {
  return decision.status === 'rejected' ? decision.reason : undefined;
}

test.describe('Tauri updater feed manifest and monotonic signature guard', () => {
  test('keeps the signed artifact envelope and platform feed as separate wire contracts', () => {
    const artifactEnvelope = {
      kind: TAURI_UPDATER_MANIFEST_KIND,
      version: '1.3.0',
      appProfile: 'desktop',
      artifact: {
        name: 'app.tar.gz',
        sha256: expectDigest(`sha256:${'a'.repeat(64)}`, 'artifactEnvelope.artifact.sha256'),
        size: 4096,
      },
      signature: { keyId: 'release', mac: 'signature' },
    };

    expect(TAURI_UPDATER_MANIFEST_FIELDS).toEqual([
      'kind',
      'version',
      'appProfile',
      'artifact',
      'signature',
    ]);
    expect(() => parseTauriUpdaterFeedManifest(artifactEnvelope, PARSE_OPTIONS)).toThrow(/unknown field/);
    expect(() => signTauriUpdaterManifest({
      kind: TAURI_UPDATER_MANIFEST_KIND,
      version: '01.3.0',
      appProfile: 'desktop',
      artifact: artifactEnvelope.artifact,
      keyId: 'release',
      keystore: { keys: { release: 'secret' } },
      algorithm: createHmacSha256SignatureAlgorithm(),
    })).toThrow(/exact semver/);
    expect(() => verifyTauriUpdaterManifest({
      rawDocument: JSON.stringify(manifestInput()),
      keystore: { keys: {} },
      algorithm: createHmacSha256SignatureAlgorithm(),
    })).toThrow(/unknown field/);
  });

  test('verifies a real Ed25519 signature and returns the selected artifact target', async () => {
    const fixture = await signedFixture();
    const decision = await evaluateUpdaterUpgrade('1.2.0', fixture.manifest, PLATFORM, fixture.policy);
    expect(decision).toEqual({
      status: 'upgrade-available',
      target: {
        platform: PLATFORM,
        version: '1.3.0',
        url: `${ALLOWED_ORIGIN}/releases/app.tar.gz`,
        sha256: `sha256:${'a'.repeat(64)}`,
        byteSize: 4096,
      },
    });
  });

  test('returns up-to-date for an exact version without requiring a platform download', async () => {
    const fixture = await signedFixture();
    const decision = await evaluateUpdaterUpgrade('1.3.0', fixture.manifest, 'ios-arm64', fixture.policy);
    expect(decision).toEqual({ status: 'up-to-date' });
  });

  test('refuses a lower release and a prerelease below the installed version', async () => {
    const fixture = await signedFixture();
    for (const lowerVersion of ['1.1.9', '1.2.0-beta.1']) {
      const lowerInput = manifestInput({ version: lowerVersion });
      const lowerParsed = parseTauriUpdaterFeedManifest(lowerInput, PARSE_OPTIONS);
      const decision = await evaluateUpdaterUpgrade('1.2.0', lowerParsed, PLATFORM, fixture.policy);
      expect(decisionReason(decision)).toBe('downgrade-refused');
    }
  });

  test('rejects signed payload changes to URL, digest, byte size, and notes', async () => {
    const fixture = await signedFixture();
    const variants: readonly ManifestInput[] = [
      {
        ...fixture.input,
        platforms: {
          ...fixture.input.platforms,
          [PLATFORM]: { ...platformEntry(fixture.input), url: `${ALLOWED_ORIGIN}/releases/other.tar.gz` },
        },
      },
      {
        ...fixture.input,
        platforms: {
          ...fixture.input.platforms,
          [PLATFORM]: { ...platformEntry(fixture.input), sha256: `sha256:${'b'.repeat(64)}` },
        },
      },
      {
        ...fixture.input,
        platforms: {
          ...fixture.input.platforms,
          [PLATFORM]: { ...platformEntry(fixture.input), byteSize: 4097 },
        },
      },
      { ...fixture.input, notes: 'Changed after release signing.' },
    ];
    for (const changedInput of variants) {
      const changedManifest = parseTauriUpdaterFeedManifest(changedInput, PARSE_OPTIONS);
      const decision = await evaluateUpdaterUpgrade('1.2.0', changedManifest, PLATFORM, fixture.policy);
      expect(decisionReason(decision)).toBe('invalid-signature');
    }
  });

  test('reports a platform absent from the signed release', async () => {
    const fixture = await signedFixture();
    const decision = await evaluateUpdaterUpgrade('1.2.0', fixture.manifest, 'darwin-aarch64', fixture.policy);
    expect(decisionReason(decision)).toBe('unsupported-platform');
  });

  test('reports an origin denied by the active evaluation policy', async () => {
    const fixture = await signedFixture();
    const decision = await evaluateUpdaterUpgrade('1.2.0', fixture.manifest, PLATFORM, {
      ...fixture.policy,
      allowedDownloadOrigins: ['https://other.example.test'],
    });
    expect(decisionReason(decision)).toBe('disallowed-origin');
  });

  test('rejects non-HTTPS, credentialed, non-canonical, and malformed manifests at parse time', () => {
    for (const url of [
      'http://downloads.example.test/app.tar.gz',
      'https://user:secret@downloads.example.test/app.tar.gz',
      'https://downloads.example.test./app.tar.gz',
      'https://downloads.example.test/app.tar.gz\n',
    ]) {
      expect(() => parseTauriUpdaterFeedManifest(manifestInput({
        platforms: { [PLATFORM]: { ...platformEntry(manifestInput()), url } },
      }), PARSE_OPTIONS)).toThrow(ContractError);
    }
    expect(() => parseTauriUpdaterFeedManifest(manifestInput({
      platforms: {
        [PLATFORM]: { ...platformEntry(manifestInput()), url: 'https://other.example.test/app.tar.gz' },
      },
    }), PARSE_OPTIONS)).toThrow(ContractError);
    expect(() => parseTauriUpdaterFeedManifest(manifestInput({
      platforms: {
        [PLATFORM]: { ...platformEntry(manifestInput()), sha256: 'sha256:ABC' },
      },
    }), PARSE_OPTIONS)).toThrow(ContractError);
    expect(() => parseTauriUpdaterFeedManifest(manifestInput({ platforms: {} }), PARSE_OPTIONS)).toThrow(ContractError);
    expect(() => parseTauriUpdaterFeedManifest(manifestInput({ version: '01.2.3' }), PARSE_OPTIONS)).toThrow(ContractError);
    expect(() => parseTauriUpdaterFeedManifest(manifestInput({ pubDate: '2026-12-10T12:30:45+00:00' }), PARSE_OPTIONS)).toThrow(ContractError);
    expect(() => parseTauriUpdaterFeedManifest(manifestInput({ notes: 'bad\u0000note' }), PARSE_OPTIONS)).toThrow(ContractError);
    expect(() => parseTauriUpdaterFeedManifest({ ...manifestInput(), unexpected: true }, PARSE_OPTIONS)).toThrow(ContractError);
    expect(() => parseTauriUpdaterFeedManifest(manifestInput({
      platforms: { unsupported: platformEntry(manifestInput()) },
    }), PARSE_OPTIONS)).toThrow(ContractError);
    expect(() => parseTauriUpdaterFeedManifest({
      ...manifestInput(),
      platforms: { [PLATFORM]: { ...platformEntry(manifestInput()), extra: 'refused' } },
    }, PARSE_OPTIONS)).toThrow(ContractError);
    for (const byteSize of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => parseTauriUpdaterFeedManifest(manifestInput({
        platforms: { [PLATFORM]: { ...platformEntry(manifestInput()), byteSize } },
      }), PARSE_OPTIONS)).toThrow(ContractError);
    }
    expect(() => parseTauriUpdaterFeedManifest(manifestInput({
      platforms: { [PLATFORM]: { ...platformEntry(manifestInput()), signature: '' } },
    }), PARSE_OPTIONS)).toThrow(ContractError);
    expect(() => parseTauriUpdaterFeedManifest(manifestInput({
      platforms: { [PLATFORM]: { ...platformEntry(manifestInput()), signature: 'a'.repeat(1025) } },
    }), PARSE_OPTIONS)).toThrow(ContractError);
  });

  test('rejects prototype-pollution and duplicate JSON keys before accepting platform maps', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const polluted = `{"schemaVersion":1,"version":"1.3.0","pubDate":"2026-12-10T12:30:45Z","notes":"x","platforms":{},"${key}":{}}`;
      expect(() => parseTauriUpdaterFeedManifestJson(polluted, PARSE_OPTIONS)).toThrow(ContractError);
    }

    const duplicatePlatform = `{"schemaVersion":1,"version":"1.3.0","pubDate":"2026-12-10T12:30:45Z","notes":"x","platforms":{"linux-x86_64":{},"linux-\\u007886_64":{}}}`;
    expect(() => parseTauriUpdaterFeedManifestJson(duplicatePlatform, PARSE_OPTIONS)).toThrow(/duplicate JSON object key/);
  });
});
