import { Buffer } from 'node:buffer';
import {
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign as signEd25519,
  type KeyObject,
} from 'node:crypto';
import {
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  canonicalTauriUpdaterFeedPayload,
  evaluateUpdaterUpgrade,
  parseTauriUpdaterFeedManifestJson,
  TAURI_UPDATER_FEED_PLATFORMS,
  type TauriUpdaterFeedManifest,
  type TauriUpdaterFeedParseOptions,
  type TauriUpdaterFeedPlatform,
  type TauriUpdaterFeedPlatformEntry,
  type TauriUpdaterUpgradeDecision,
} from '../contracts/updater-feed-manifest.js';
import { parseExactSemverVersion } from '../../../src/contracts/version-range.js';

const PRIVATE_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const PUBLIC_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const MAX_KEY_MATERIAL_LENGTH = 65536;

interface SignArguments {
  readonly command: 'sign';
  readonly inputPath: string;
  readonly privateKeyEnvironmentName: string;
  readonly outputPath: string;
  readonly allowedOrigins: readonly string[];
}

interface VerifyArguments {
  readonly command: 'verify';
  readonly manifestPath: string;
  readonly publicKeyEnvironmentName: string;
  readonly currentVersion: string;
  readonly platform: TauriUpdaterFeedPlatform;
  readonly allowedOrigins: readonly string[];
}

export type UpdaterManifestCliArguments = SignArguments | VerifyArguments;

export type UpdaterManifestCliResult =
  | { readonly status: 'ok'; readonly exitCode: 0; readonly json: string }
  | { readonly status: 'rejected'; readonly exitCode: 1; readonly json: string }
  | { readonly status: 'invalid-input'; readonly exitCode: 1; readonly json: string };

function failInput(): Error {
  return new Error('invalid updater manifest input');
}

function isPlatform(value: string): value is TauriUpdaterFeedPlatform {
  return TAURI_UPDATER_FEED_PLATFORMS.some((platform) => platform === value);
}

function parseAllowedOriginsCsv(value: string): readonly string[] {
  const origins = value.split(',').map((origin) => origin.trim());
  if (origins.length === 0 || origins.some((origin) => origin.length === 0)) throw failInput();
  return origins;
}

function isEnvironmentName(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

function takeRequired(options: ReadonlyMap<string, string>, flag: string): string {
  const value = options.get(flag);
  if (value === undefined || value.length === 0) throw failInput();
  return value;
}

export function parseUpdaterManifestCliArguments(argv: readonly string[]): UpdaterManifestCliArguments {
  const command = argv[0];
  if (command !== 'sign' && command !== 'verify') throw failInput();
  const options = new Map<string, string>();
  const permitted = command === 'sign'
    ? new Set(['--input', '--private-key-env', '--out', '--allowed-origins'])
    : new Set(['--manifest', '--public-key-env', '--current-version', '--platform', '--allowed-origins']);

  for (let index = 1; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === undefined || !permitted.has(flag) || options.has(flag)) throw failInput();
    const value = argv[index + 1];
    if (value === undefined || value.length === 0 || value.startsWith('--')) throw failInput();
    options.set(flag, value);
    index += 1;
  }

  if (options.size !== permitted.size) throw failInput();
  const allowedOrigins = parseAllowedOriginsCsv(takeRequired(options, '--allowed-origins'));
  if (command === 'sign') {
    const privateKeyEnvironmentName = takeRequired(options, '--private-key-env');
    if (!isEnvironmentName(privateKeyEnvironmentName)) throw failInput();
    return {
      command,
      inputPath: takeRequired(options, '--input'),
      privateKeyEnvironmentName,
      outputPath: takeRequired(options, '--out'),
      allowedOrigins,
    };
  }

  const publicKeyEnvironmentName = takeRequired(options, '--public-key-env');
  const platform = takeRequired(options, '--platform');
  if (!isEnvironmentName(publicKeyEnvironmentName) || !isPlatform(platform)) throw failInput();
  const currentVersion = takeRequired(options, '--current-version');
  parseExactSemverVersion(currentVersion, 'currentVersion');
  return {
    command,
    manifestPath: takeRequired(options, '--manifest'),
    publicKeyEnvironmentName,
    currentVersion,
    platform,
    allowedOrigins,
  };
}

function decodeBase64Material(value: string): Buffer {
  if (value.length === 0 || value.length > MAX_KEY_MATERIAL_LENGTH || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw failInput();
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length === 0 || decoded.toString('base64') !== value) throw failInput();
  return decoded;
}

function parseEd25519PrivateKey(material: string): KeyObject {
  if (material.length === 0 || material.length > MAX_KEY_MATERIAL_LENGTH) throw failInput();
  let key: KeyObject;
  try {
    if (material.startsWith('-----BEGIN ')) {
      if (!material.startsWith('-----BEGIN PRIVATE KEY-----')) throw failInput();
      key = createPrivateKey(material);
    } else {
      const decoded = decodeBase64Material(material);
      const der = decoded.byteLength === 32
        ? Buffer.concat([PRIVATE_PKCS8_PREFIX, decoded])
        : decoded;
      key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    }
  } catch {
    throw failInput();
  }
  if (key.asymmetricKeyType !== 'ed25519') throw failInput();
  return key;
}

function parseEd25519PublicKey(material: string): Uint8Array {
  if (material.length === 0 || material.length > MAX_KEY_MATERIAL_LENGTH) throw failInput();
  let key: KeyObject;
  try {
    if (material.startsWith('-----BEGIN ')) {
      if (!material.startsWith('-----BEGIN PUBLIC KEY-----')) throw failInput();
      key = createPublicKey(material);
    } else {
      const decoded = decodeBase64Material(material);
      const der = decoded.byteLength === 32
        ? Buffer.concat([PUBLIC_SPKI_PREFIX, decoded])
        : decoded;
      key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    }
  } catch {
    throw failInput();
  }
  if (key.asymmetricKeyType !== 'ed25519') throw failInput();
  const exported = key.export({ type: 'spki', format: 'der' });
  if (!Buffer.isBuffer(exported) || exported.byteLength < 32) throw failInput();
  return new Uint8Array(exported.subarray(exported.byteLength - 32));
}

function sortedManifestPlatforms(
  manifest: TauriUpdaterFeedManifest,
  signatureForPayload: string,
): Partial<Record<TauriUpdaterFeedPlatform, TauriUpdaterFeedPlatformEntry>> {
  const platforms: Partial<Record<TauriUpdaterFeedPlatform, TauriUpdaterFeedPlatformEntry>> = {};
  for (const platform of TAURI_UPDATER_FEED_PLATFORMS) {
    const entry = manifest.platforms[platform];
    if (entry !== undefined) {
      platforms[platform] = {
        url: entry.url,
        sha256: entry.sha256,
        signature: signatureForPayload,
        byteSize: entry.byteSize,
      };
    }
  }
  return platforms;
}

export function signUpdaterFeedManifest(
  inputJson: string,
  privateKeyMaterial: string,
  allowedDownloadOrigins: readonly string[],
): string {
  const parseOptions: TauriUpdaterFeedParseOptions = { allowedDownloadOrigins };
  const manifest = parseTauriUpdaterFeedManifestJson(inputJson, parseOptions);
  const privateKey = parseEd25519PrivateKey(privateKeyMaterial);
  const payload = canonicalTauriUpdaterFeedPayload(manifest);
  const signature = signEd25519(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64url');
  return `${JSON.stringify({
    schemaVersion: manifest.schemaVersion,
    version: manifest.version,
    pubDate: manifest.pubDate,
    notes: manifest.notes,
    platforms: sortedManifestPlatforms(manifest, signature),
  }, null, 2)}\n`;
}

export async function verifyUpdaterFeedManifest(
  manifestJson: string,
  publicKeyMaterial: string,
  currentVersion: string,
  platform: TauriUpdaterFeedPlatform,
  allowedDownloadOrigins: readonly string[],
): Promise<TauriUpdaterUpgradeDecision> {
  const parseOptions: TauriUpdaterFeedParseOptions = { allowedDownloadOrigins };
  const manifest = parseTauriUpdaterFeedManifestJson(manifestJson, parseOptions);
  const ed25519PublicKey = parseEd25519PublicKey(publicKeyMaterial);
  return evaluateUpdaterUpgrade(currentVersion, manifest, platform, {
    allowedDownloadOrigins,
    ed25519PublicKey,
  });
}

function readKeyFromEnvironment(environment: Readonly<NodeJS.ProcessEnv>, name: string): string {
  const value = environment[name];
  if (value === undefined || value.length === 0) throw failInput();
  return value;
}

function writeAtomic(outputPath: string, contents: string): void {
  const absolutePath = resolve(outputPath);
  const temporaryPath = resolve(dirname(absolutePath), `.${basename(absolutePath)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporaryPath, contents, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    renameSync(temporaryPath, absolutePath);
  } catch {
    rmSync(temporaryPath, { force: true });
    throw failInput();
  }
}

function jsonResult(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

export async function runUpdaterManifestCli(
  argv: readonly string[],
  environment: Readonly<NodeJS.ProcessEnv> = process.env,
): Promise<UpdaterManifestCliResult> {
  try {
    const args = parseUpdaterManifestCliArguments(argv);
    if (args.command === 'sign') {
      const inputJson = readFileSync(resolve(args.inputPath), 'utf8');
      const privateKeyMaterial = readKeyFromEnvironment(environment, args.privateKeyEnvironmentName);
      const signedJson = signUpdaterFeedManifest(inputJson, privateKeyMaterial, args.allowedOrigins);
      writeAtomic(args.outputPath, signedJson);
      return { status: 'ok', exitCode: 0, json: jsonResult({ ok: true }) };
    }

    const manifestJson = readFileSync(resolve(args.manifestPath), 'utf8');
    const publicKeyMaterial = readKeyFromEnvironment(environment, args.publicKeyEnvironmentName);
    const decision = await verifyUpdaterFeedManifest(
      manifestJson,
      publicKeyMaterial,
      args.currentVersion,
      args.platform,
      args.allowedOrigins,
    );
    if (decision.status === 'rejected') {
      return { status: 'rejected', exitCode: 1, json: jsonResult({ ok: false, decision }) };
    }
    return { status: 'ok', exitCode: 0, json: jsonResult({ ok: true, decision }) };
  } catch {
    return { status: 'invalid-input', exitCode: 1, json: jsonResult({ ok: false, error: 'invalid-input' }) };
  }
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && pathToFileURL(resolve(invokedPath)).href === import.meta.url) {
  void runUpdaterManifestCli(process.argv.slice(2)).then((result) => {
    const stream = result.status === 'invalid-input' ? process.stderr : process.stdout;
    stream.write(result.json);
    process.exitCode = result.exitCode;
  }).catch(() => {
    process.stderr.write('{"ok":false,"error":"invalid-input"}\n');
    process.exitCode = 1;
  });
}
