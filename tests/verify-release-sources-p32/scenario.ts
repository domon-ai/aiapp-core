import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createReleaseManifestKeystore,
  signReleaseSourceManifest,
} from '../../src/contracts/release-manifest-sources.js';
import type { ReleaseSourceManifestEnvelope } from '../../src/contracts/release-manifest-sources.js';
import type { Digest } from '../../src/contracts/types.js';

export const SOURCE_A = 'origin-a';
export const SOURCE_B = 'origin-b';
export const SECRET_A = 'p32-secret-origin-a';
export const SECRET_B = 'p32-secret-origin-b';

export const RELEASE_ID: Digest = `sha256:${'7a'.repeat(32)}`;
export const RELEASE_ID_OTHER: Digest = `sha256:${'bb'.repeat(32)}`;
const DIGEST_INDEX: Digest = `sha256:${'aa'.repeat(32)}`;
const DIGEST_SCRIPT: Digest = `sha256:${'cc'.repeat(32)}`;

export function baseManifest(): Record<string, unknown> {
  return {
    releaseId: RELEASE_ID,
    version: '1.2.3',
    artifacts: [
      { role: 'index-html', digest: DIGEST_INDEX },
      { role: 'client-script', digest: DIGEST_SCRIPT },
    ],
    capabilities: ['/host/status', '/service/gateway'],
  };
}

/** Same logical release content as baseManifest, different key/array/capability order. */
export function reorderedManifest(): Record<string, unknown> {
  return {
    capabilities: ['/service/gateway', '/host/status'],
    artifacts: [
      { role: 'client-script', digest: DIGEST_SCRIPT },
      { role: 'index-html', digest: DIGEST_INDEX },
    ],
    version: '1.2.3',
    releaseId: RELEASE_ID,
  };
}

export function defaultKeystoreJson(): Record<string, unknown> {
  return { keys: { [SOURCE_A]: SECRET_A, [SOURCE_B]: SECRET_B } };
}

export function signFor(
  sourceId: string,
  secret: string,
  manifest: unknown,
  releaseId: Digest = RELEASE_ID,
): ReleaseSourceManifestEnvelope {
  const keystore = createReleaseManifestKeystore({ keys: { [sourceId]: secret } });
  return signReleaseSourceManifest({ sourceId, releaseId, manifest, keystore });
}

export function makeScenarioDir(): string {
  return mkdtempSync(join(tmpdir(), 'verify-release-sources-p32-'));
}

export function removeScenarioDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export function writeJsonFile(dir: string, name: string, value: unknown): string {
  const path = join(dir, name);
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  return path;
}

export function writeDefaultKeystore(dir: string): string {
  return writeJsonFile(dir, 'keystore.json', defaultKeystoreJson());
}

export function writeSourceEnvelope(
  dir: string,
  fileName: string,
  sourceId: string,
  secret: string,
  manifest: unknown,
  releaseId: Digest = RELEASE_ID,
): string {
  return writeJsonFile(dir, fileName, signFor(sourceId, secret, manifest, releaseId));
}

export interface HappyPair {
  readonly keystorePath: string;
  readonly inputs: readonly string[];
}

/** Valid two-source scenario: origin-a canonical order, origin-b reordered serialization. */
export function writeHappyPair(dir: string): HappyPair {
  return {
    keystorePath: writeDefaultKeystore(dir),
    inputs: [
      writeSourceEnvelope(dir, 'origin-a.json', SOURCE_A, SECRET_A, baseManifest()),
      writeSourceEnvelope(dir, 'origin-b.json', SOURCE_B, SECRET_B, reorderedManifest()),
    ],
  };
}

export function argvFor(keystorePath: string, inputs: readonly string[]): string[] {
  return ['--keystore', keystorePath, ...inputs];
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function expectRecord(value: unknown): Record<string, unknown> {
  if (!isJsonObject(value)) {
    throw new Error(`expected a JSON object, got: ${JSON.stringify(value) ?? String(value)}`);
  }
  return value;
}

export function expectArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`expected a JSON array, got: ${JSON.stringify(value) ?? String(value)}`);
  }
  return value;
}
