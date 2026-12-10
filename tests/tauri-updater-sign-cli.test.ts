import { Buffer } from 'node:buffer';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { expect, test } from '@playwright/test';

const PLATFORM = 'linux-x86_64';
const DOWNLOAD_ORIGIN = 'https://downloads.example.test';
const ALLOWED_ORIGINS = DOWNLOAD_ORIGIN;
const PRIVATE_KEY_ENV = 'TAURI_UPDATER_TEST_PRIVATE_KEY';
const PUBLIC_KEY_ENV = 'TAURI_UPDATER_TEST_PUBLIC_KEY';
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = resolve(REPO_ROOT, 'hosts/tauri/scripts/sign-updater-manifest.ts');

interface CliProcessResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(
  args: readonly string[],
  privateKeyMaterial: readonly string[],
  publicKeyBase64: string,
): CliProcessResult {
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    [PRIVATE_KEY_ENV]: privateKeyMaterial[0] ?? '',
    [PUBLIC_KEY_ENV]: publicKeyBase64,
  };
  delete environment.NO_COLOR;
  delete environment.FORCE_COLOR;
  const result = spawnSync(process.execPath, ['--import', 'tsx', CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: environment,
    maxBuffer: 1024 * 1024,
  });
  if (result.error !== undefined) throw new Error('updater CLI process could not start');
  if (privateKeyMaterial.some((material) => result.stdout.includes(material) || result.stderr.includes(material))) {
    throw new Error('updater CLI output included private key material');
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('Tauri updater signing CLI signs, verifies, rejects tampering, and redacts keys', () => {
  const workspace = mkdtempSync(resolve(tmpdir(), 'tauri-updater-sign-cli-'));
  try {
    const pair = generateKeyPairSync('ed25519');
    const privateKeyExport = pair.privateKey.export({ type: 'pkcs8', format: 'pem' });
    if (typeof privateKeyExport !== 'string') throw new Error('private key export did not produce PEM');
    const privateKeyDer = pair.privateKey.export({ type: 'pkcs8', format: 'der' });
    if (!Buffer.isBuffer(privateKeyDer)) throw new Error('private key export did not produce DER');
    const privateKeyMaterial = [privateKeyExport, privateKeyDer.toString('base64')];
    const publicKeyDer = pair.publicKey.export({ type: 'spki', format: 'der' });
    const publicKeyRaw = publicKeyDer.subarray(publicKeyDer.byteLength - 32);
    const publicKeyBase64 = Buffer.from(publicKeyRaw).toString('base64');
    const inputPath = resolve(workspace, 'unsigned.json');
    const outputPath = resolve(workspace, 'signed.json');
    const unsignedManifest = {
      schemaVersion: 1,
      version: '1.3.0',
      pubDate: '2026-12-10T12:30:45.123Z',
      notes: 'Security and stability update.',
      platforms: {
        [PLATFORM]: {
          url: `${DOWNLOAD_ORIGIN}/releases/app.tar.gz`,
          sha256: `sha256:${'a'.repeat(64)}`,
          signature: 'AA',
          byteSize: 4096,
        },
      },
    };
    writeFileSync(inputPath, `${JSON.stringify(unsignedManifest)}\n`, 'utf8');

    const signed = runCli([
      'sign',
      '--input', inputPath,
      '--private-key-env', PRIVATE_KEY_ENV,
      '--out', outputPath,
      '--allowed-origins', ALLOWED_ORIGINS,
    ], privateKeyMaterial, publicKeyBase64);
    expect(signed.status).toBe(0);
    expect(signed.stdout).toBe('{"ok":true}\n');
    expect(signed.stderr).toBe('');
    const signedJson = readFileSync(outputPath, 'utf8');
    expect(signedJson).toContain('"signature":');

    const deniedOutputPath = resolve(workspace, 'denied.json');
    const deniedSign = runCli([
      'sign',
      '--input', inputPath,
      '--private-key-env', PRIVATE_KEY_ENV,
      '--out', deniedOutputPath,
      '--allowed-origins', 'https://other.example.test',
    ], privateKeyMaterial, publicKeyBase64);
    expect(deniedSign.status).toBe(1);
    expect(deniedSign.stdout).toBe('');
    expect(deniedSign.stderr).toBe('{"ok":false,"error":"invalid-input"}\n');
    expect(existsSync(deniedOutputPath)).toBe(false);

    const upgrade = runCli([
      'verify',
      '--manifest', outputPath,
      '--public-key-env', PUBLIC_KEY_ENV,
      '--current-version', '1.2.0',
      '--platform', PLATFORM,
      '--allowed-origins', ALLOWED_ORIGINS,
    ], privateKeyMaterial, publicKeyBase64);
    expect(upgrade.status).toBe(0);
    expect(upgrade.stdout).toContain('"status":"upgrade-available"');
    expect(upgrade.stdout).toContain('"url":"https://downloads.example.test/releases/app.tar.gz"');
    expect(upgrade.stderr).toBe('');

    const current = runCli([
      'verify',
      '--manifest', outputPath,
      '--public-key-env', PUBLIC_KEY_ENV,
      '--current-version', '1.3.0',
      '--platform', PLATFORM,
      '--allowed-origins', ALLOWED_ORIGINS,
    ], privateKeyMaterial, publicKeyBase64);
    expect(current.status).toBe(0);
    expect(current.stdout).toBe('{"ok":true,"decision":{"status":"up-to-date"}}\n');

    const downgrade = runCli([
      'verify',
      '--manifest', outputPath,
      '--public-key-env', PUBLIC_KEY_ENV,
      '--current-version', '1.4.0',
      '--platform', PLATFORM,
      '--allowed-origins', ALLOWED_ORIGINS,
    ], privateKeyMaterial, publicKeyBase64);
    expect(downgrade.status).toBe(1);
    expect(downgrade.stdout).toBe('{"ok":false,"decision":{"status":"rejected","reason":"downgrade-refused"}}\n');
    expect(downgrade.stderr).toBe('');

    const tamperedPath = resolve(workspace, 'tampered.json');
    writeFileSync(
      tamperedPath,
      signedJson.replace('Security and stability update.', 'Changed after release signing.'),
      'utf8',
    );
    const tampered = runCli([
      'verify',
      '--manifest', tamperedPath,
      '--public-key-env', PUBLIC_KEY_ENV,
      '--current-version', '1.2.0',
      '--platform', PLATFORM,
      '--allowed-origins', ALLOWED_ORIGINS,
    ], privateKeyMaterial, publicKeyBase64);
    expect(tampered.status).toBe(1);
    expect(tampered.stdout).toBe('{"ok":false,"decision":{"status":"rejected","reason":"invalid-signature"}}\n');
    expect(tampered.stderr).toBe('');

    const disallowedOrigin = runCli([
      'verify',
      '--manifest', outputPath,
      '--public-key-env', PUBLIC_KEY_ENV,
      '--current-version', '1.2.0',
      '--platform', PLATFORM,
      '--allowed-origins', 'https://other.example.test',
    ], privateKeyMaterial, publicKeyBase64);
    expect(disallowedOrigin.status).toBe(1);
    expect(disallowedOrigin.stdout).toBe('');
    expect(disallowedOrigin.stderr).toBe('{"ok":false,"error":"invalid-input"}\n');

    const unknownFlag = runCli([
      'verify',
      '--manifest', outputPath,
      '--public-key-env', PUBLIC_KEY_ENV,
      '--current-version', '1.2.0',
      '--platform', PLATFORM,
      '--allowed-origins', ALLOWED_ORIGINS,
      '--unexpected', 'value',
    ], privateKeyMaterial, publicKeyBase64);
    expect(unknownFlag.status).toBe(1);
    expect(unknownFlag.stdout).toBe('');
    expect(unknownFlag.stderr).toBe('{"ok":false,"error":"invalid-input"}\n');
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
