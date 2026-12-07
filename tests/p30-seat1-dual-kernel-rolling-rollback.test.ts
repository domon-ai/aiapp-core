/**
 * P30 Seat 1 — Face B: dual-kernel rolling upgrade/rollback atomicity over the
 * real SUPPORTED_DSH_KERNELS double entry (0.2.2-rc.4 + 0.2.2-rc.5) and the
 * real migrated SQLite catalog (browser-free, P17① family extension).
 *
 * Faces (SPEC /tmp/p30-seat1/SPEC.md):
 *   B1  rolling upgrade across kernel generations keeps both registered bases
 *       digest+size verified; activating the new generation never disturbs the
 *       old one.
 *   B2  the kernel/release switch is atomic at request level: during a live
 *       activation every response is byte-exactly one full generation's page
 *       and its advertised release id belongs to that same generation — a
 *       request never observes the two generations mixed.
 *   B3  rollback target verification: rolling back to the previous generation
 *       refuses when its registered kernel base no longer digest-verifies, and
 *       converges (no sticky refusal) once the bytes are restored.
 *   B4  a forward roll refused mid-flight leaves pointer, generation, and
 *       catalog untouched; the same activation succeeds after restoration.
 *
 * Port band: 19900-19909 only. The server face binds exactly one listener on
 * 19902 and releases it on cleanup.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';

import { canonicalJson, ContractError, parseCompositionLock } from '../src/contracts/index.js';
import type { ArtifactRecord, CompositionLock, Digest } from '../src/contracts/index.js';
import {
  activateRelease,
  getKernelStatus,
  getReleaseStatus,
  initHello,
  prepareActivation,
  prepareDshKernel,
  readDshKernelBase,
  rollbackRelease,
  runMigrations,
  SUPPORTED_DSH_KERNELS,
} from '../src/control/index.js';
import { resolveActiveEntry } from '../src/runtime/catalog.js';
import { startDevServer, type DevServer } from '../src/runtime/entry.js';
import type { LoaderDispatchRequest, LoaderGateway } from '../src/runtime/loader/index.js';

const APP_ID = 'p30-rolling';
const ENVIRONMENT = 'local';
/** Only the 19900-19909 band is used: one server listener on 19902. */
const SERVER_PORT = 19902;
const SERVER_ORIGIN = `http://127.0.0.1:${SERVER_PORT}`;
const RC4 = SUPPORTED_DSH_KERNELS.find((entry) => entry.version === '0.2.2-rc.4');
const RC5 = SUPPORTED_DSH_KERNELS.find((entry) => entry.version === '0.2.2-rc.5');

interface ArtifactPart {
  record: ArtifactRecord;
  bytes: Buffer;
}

interface RegisteredRelease {
  releaseId: string;
  workDir: string;
  page: string;
}

interface KernelFixture {
  root: string;
  dbPath: string;
  /** version -> registered (digest-verified) kernel base artifact path. */
  kernelBasePaths: Map<string, string>;
  releases: Map<string, RegisteredRelease>;
}

function sha256Bytes(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function kernelPage(label: string): string {
  return `<!doctype html><html lang="en"><body><main><h1>p30 ${label}</h1></main></body></html>\n`;
}

const OLD_PAGE = kernelPage('gen-rc4');
const NEW_PAGE = kernelPage('gen-rc5');

function buildArtifactParts(label: string): ArtifactPart[] {
  const sources: Array<{ role: ArtifactRecord['role']; mediaType: string; bytes: Buffer }> = [
    { role: 'index-html', mediaType: 'text/html', bytes: Buffer.from(kernelPage(label), 'utf8') },
    { role: 'client-script', mediaType: 'text/javascript', bytes: Buffer.from(`export const p30Client = "client-${label}";\n`, 'utf8') },
    { role: 'host-module', mediaType: 'text/javascript', bytes: Buffer.from('export default { services: {} };\n', 'utf8') },
  ];
  return sources.map((source) => ({
    record: {
      role: source.role,
      digest: sha256Bytes(source.bytes),
      mediaType: source.mediaType,
      byteSize: source.bytes.byteLength,
    },
    bytes: source.bytes,
  }));
}

function buildKernelLock(
  appId: string,
  domains: string[],
  parts: ArtifactPart[],
  kernel: SupportedKernelEntry,
  baseBytes: Buffer,
): CompositionLock {
  return parseCompositionLock({
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: appId, environment: ENVIRONMENT, domains },
    plugins: [
      {
        id: 'p30-rolling-plugin',
        version: '0.1.0',
        source: { kind: 'local' },
        selectedExports: ['shell', 'client', 'host'],
      },
    ],
    hostInterfaceVersion: 1,
    artifacts: [
      ...parts.map((part) => part.record),
      {
        role: 'dsh-kernel-base',
        digest: kernel.runtimeArtifactSha256,
        mediaType: 'text/javascript',
        byteSize: baseBytes.byteLength,
      },
    ],
    dshKernel: {
      upstreamTag: kernel.upstreamTag,
      version: kernel.version,
      commit: kernel.commit,
      pluginInterfaceVersion: kernel.pluginInterfaceVersion,
      runtimeArtifactSha256: kernel.runtimeArtifactSha256,
      sdkSha256: kernel.sdkSha256,
    },
  });
}

type SupportedKernelEntry = NonNullable<typeof RC4>;

function kernelPin(kernel: SupportedKernelEntry): {
  upstreamTag: string;
  version: string;
  commit: string;
  pluginInterfaceVersion: number;
  runtimeArtifactSha256: Digest;
  sdkSha256: Digest;
} {
  return {
    upstreamTag: kernel.upstreamTag,
    version: kernel.version,
    commit: kernel.commit,
    pluginInterfaceVersion: kernel.pluginInterfaceVersion,
    runtimeArtifactSha256: kernel.runtimeArtifactSha256,
    sdkSha256: kernel.sdkSha256,
  };
}

function makeKernelFixture(): KernelFixture {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-p30-seat1-'));
  const dbPath = join(root, 'catalog.sqlite');
  runMigrations(dbPath);
  const fx: KernelFixture = { root, dbPath, kernelBasePaths: new Map(), releases: new Map() };
  for (const kernel of [RC4, RC5]) {
    if (kernel === undefined) throw new Error('SUPPORTED_DSH_KERNELS must register both 0.2.2-rc.4 and 0.2.2-rc.5');
    const kernelWorkDir = join(root, `kernels-${kernel.version}`);
    mkdirSync(kernelWorkDir, { recursive: true });
    prepareDshKernel({ dbPath, workDir: kernelWorkDir, version: kernel.version });
    const verified = readDshKernelBase({ dbPath, pin: kernelPin(kernel) });
    fx.kernelBasePaths.set(kernel.version, verified.artifactPath);
  }
  return fx;
}

function cleanupFixture(fx: KernelFixture): void {
  rmSync(fx.root, { recursive: true, force: true });
}

function registerKernelRelease(
  fx: KernelFixture,
  opts: { label: string; kernel: SupportedKernelEntry; alsoCopyTo?: string },
): RegisteredRelease {
  const workDir = join(fx.root, `work-${opts.label}`);
  const artifactsDir = join(workDir, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  const parts = buildArtifactParts(opts.label);
  const baseBytes = readFileSync(fx.kernelBasePaths.get(opts.kernel.version)!);
  const allParts: ArtifactPart[] = [
    ...parts,
    {
      record: {
        role: 'dsh-kernel-base',
        digest: opts.kernel.runtimeArtifactSha256,
        mediaType: 'text/javascript',
        byteSize: baseBytes.byteLength,
      },
      bytes: baseBytes,
    },
  ];
  for (const part of allParts) {
    const fileName = part.record.digest.slice('sha256:'.length);
    writeFileSync(join(artifactsDir, fileName), part.bytes);
    if (opts.alsoCopyTo !== undefined) {
      writeFileSync(join(opts.alsoCopyTo, 'artifacts', fileName), part.bytes);
    }
  }
  const lock = buildKernelLock(APP_ID, [SERVER_ORIGIN], parts, opts.kernel, baseBytes);
  writeFileSync(join(workDir, 'lock.json'), `${canonicalJson(lock)}\n`, 'utf8');
  const releaseId = initHello({ dbPath: fx.dbPath, workDir, allowedOrigins: [SERVER_ORIGIN] }).releaseId;
  const registered = { releaseId, workDir, page: kernelPage(opts.label) };
  fx.releases.set(opts.label, registered);
  return registered;
}

function activate(fx: KernelFixture, label: string): { releaseGeneration: number; activeReleaseId: string } {
  const release = fx.releases.get(label);
  if (release === undefined) throw new Error(`activate: release ${label} not registered`);
  const prep = prepareActivation({
    dbPath: fx.dbPath,
    workDir: release.workDir,
    appId: APP_ID,
    environment: ENVIRONMENT,
    targetReleaseId: release.releaseId,
  });
  return activateRelease({
    dbPath: fx.dbPath,
    workDir: release.workDir,
    appId: APP_ID,
    environment: ENVIRONMENT,
    targetReleaseId: prep.targetReleaseId,
    expectedReleaseGeneration: prep.expectedReleaseGeneration,
  });
}

function rollbackTo(fx: KernelFixture, label: string, expectedGeneration: number): ReturnType<typeof rollbackRelease> {
  const release = fx.releases.get(label);
  if (release === undefined) throw new Error(`rollbackTo: release ${label} not registered`);
  return rollbackRelease({
    dbPath: fx.dbPath,
    appId: APP_ID,
    environment: ENVIRONMENT,
    targetReleaseId: release.releaseId,
    expectedGeneration,
  });
}

function catchContractError(run: () => unknown): ContractError {
  let caught: unknown;
  try {
    run();
  } catch (err) {
    caught = err;
  }
  expect(caught, 'expected the call to throw ContractError').toBeInstanceOf(ContractError);
  return caught as ContractError;
}

/** Byte-exact catalog snapshot used to prove refused operations leave no residue. */
function catalogSnapshot(fx: KernelFixture): string {
  const db = new DatabaseSync(fx.dbPath, { readOnly: true });
  try {
    const tables = ['apps', 'entries', 'releases', 'release_artifacts', 'release_export_deps', 'app_environments'];
    const snap: Record<string, unknown[]> = {};
    for (const table of tables) {
      snap[table] = db.prepare(`SELECT * FROM ${table} ORDER BY rowid ASC`).all();
    }
    return canonicalJson(snap);
  } finally {
    db.close();
  }
}

/** The release id advertised for THIS request by the Server-Timing page info. */
function advertisedReleaseId(response: Response): string | null {
  const header = response.headers.get('server-timing') ?? '';
  const match = /aiapppage;desc="([^"]+)"/.exec(header);
  return match === null ? null : match[1]!;
}

const echoGateway: LoaderGateway = {
  async dispatch(_req: LoaderDispatchRequest) {
    return {
      status: 200,
      body: '{"ok":true}',
      loaderGets: 1,
      loaderBinds: 1,
      codeFetches: 1,
      businessDispatches: 1,
      unregisteredRejects: 0,
      contractViolations: 0,
      digestFailures: 0,
      businessHandlerInvoked: true,
      actualAudit: null,
    };
  },
  stats() {
    return {
      loaderGets: 0,
      loaderBinds: 0,
      codeFetches: 0,
      boundKeys: [],
      businessDispatches: 0,
      unregisteredRejects: 0,
      contractViolations: 0,
      digestFailures: 0,
      lastDispatchAudit: null,
    };
  },
  lastDispatchModuleSample() {
    return null;
  },
  async dispose() {},
};

test.describe('P30-B: dual-kernel rolling upgrade/rollback atomicity', () => {
  test('B1: rolling forward keeps both registered kernel generations digest-verified', () => {
    const fx = makeKernelFixture();
    try {
      expect(RC4?.runtimeArtifactSha256).not.toBeUndefined();
      const r1 = registerKernelRelease(fx, { label: 'gen-rc4', kernel: RC4! });
      const r2 = registerKernelRelease(fx, { label: 'gen-rc5', kernel: RC5! });
      expect(activate(fx, 'gen-rc4')).toMatchObject({ releaseGeneration: 1, activeReleaseId: r1.releaseId });

      for (const kernel of [RC4!, RC5!]) {
        const record = readDshKernelBase({ dbPath: fx.dbPath, pin: kernelPin(kernel) });
        expect(record.content.byteLength).toBe(kernel.byteSize);
      }
      const status = getKernelStatus({ dbPath: fx.dbPath });
      expect(status.bases.map((base) => base.version).sort()).toEqual(['0.2.2-rc.4', '0.2.2-rc.5']);
      expect([...new Set(status.pointers.map((pointer) => pointer.kernelVersion))].sort()).toEqual([
        '0.2.2-rc.4',
        '0.2.2-rc.5',
      ]);

      expect(activate(fx, 'gen-rc5')).toMatchObject({ releaseGeneration: 2, activeReleaseId: r2.releaseId });
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r2.releaseId,
        releaseGeneration: 2,
      });

      const oldGeneration = readDshKernelBase({ dbPath: fx.dbPath, pin: kernelPin(RC4!) });
      expect(oldGeneration.content.byteLength).toBe(RC4!.byteSize);
      const newGeneration = readDshKernelBase({ dbPath: fx.dbPath, pin: kernelPin(RC5!) });
      expect(newGeneration.content.byteLength).toBe(RC5!.byteSize);
      for (const pointer of getKernelStatus({ dbPath: fx.dbPath }).pointers) {
        expect(pointer.generation).toBe(1);
      }
    } finally {
      cleanupFixture(fx);
    }
  });

  test('B2: a concurrent activation never splits a request across the two kernel generations', async () => {
    const fx = makeKernelFixture();
    let server: DevServer | undefined;
    try {
      const serverWorkDir = join(fx.root, 'server-work');
      mkdirSync(join(serverWorkDir, 'artifacts'), { recursive: true });
      const r1 = registerKernelRelease(fx, { label: 'gen-rc4', kernel: RC4!, alsoCopyTo: serverWorkDir });
      const r2 = registerKernelRelease(fx, { label: 'gen-rc5', kernel: RC5!, alsoCopyTo: serverWorkDir });
      activate(fx, 'gen-rc4');

      server = await startDevServer({
        dbPath: fx.dbPath,
        workDir: serverWorkDir,
        port: SERVER_PORT,
        gateway: echoGateway,
      });
      expect(server.port).toBe(SERVER_PORT);

      const warm = await fetch(`${SERVER_ORIGIN}/`);
      expect(await warm.text()).toBe(OLD_PAGE);
      expect(advertisedReleaseId(warm)).toBe(r1.releaseId);

      const pagesByRelease = new Map<string, string>([
        [r1.releaseId, OLD_PAGE],
        [r2.releaseId, NEW_PAGE],
      ]);
      const waveSize = 50;
      const wave = Array.from({ length: waveSize }, () => fetch(`${SERVER_ORIGIN}/`));
      const activation = activate(fx, 'gen-rc5');
      expect(activation).toMatchObject({ releaseGeneration: 2 });
      const responses = await Promise.all(wave);
      for (const response of responses) {
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(body === OLD_PAGE || body === NEW_PAGE).toBe(true);
        const releaseId = advertisedReleaseId(response);
        expect(releaseId).not.toBeNull();
        expect(body).toBe(pagesByRelease.get(releaseId!));
      }

      const after = await fetch(`${SERVER_ORIGIN}/`);
      expect(await after.text()).toBe(NEW_PAGE);
      expect(advertisedReleaseId(after)).toBe(r2.releaseId);
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: r2.releaseId,
        releaseGeneration: 2,
      });
    } finally {
      if (server !== undefined) {
        await server.close().catch(() => {});
      }
      cleanupFixture(fx);
    }
  });

  test('B3: rollback to the previous generation refuses when its kernel base no longer digest-verifies', () => {
    const fx = makeKernelFixture();
    try {
      registerKernelRelease(fx, { label: 'gen-rc4', kernel: RC4! });
      registerKernelRelease(fx, { label: 'gen-rc5', kernel: RC5! });
      activate(fx, 'gen-rc4');
      activate(fx, 'gen-rc5');

      const oldBasePath = fx.kernelBasePaths.get(RC4!.version)!;
      const pristine = readFileSync(oldBasePath);
      const flipped = Buffer.from(pristine);
      flipped[0] = flipped[0]! ^ 0xff;
      writeFileSync(oldBasePath, flipped);

      const tamperedSnapshot = catalogSnapshot(fx);
      const err = catchContractError(() => rollbackTo(fx, 'gen-rc4', 2));
      expect(err.message).toContain('rollbackRelease');
      expect(err.message).toMatch(/DSH kernel artifact digest mismatch/);
      expect(catalogSnapshot(fx)).toBe(tamperedSnapshot);
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: fx.releases.get('gen-rc5')!.releaseId,
        releaseGeneration: 2,
      });
      expect(resolveActiveEntry(fx.dbPath, SERVER_ORIGIN).status).toBe('ok');

      writeFileSync(oldBasePath, pristine);
      expect(rollbackTo(fx, 'gen-rc4', 2)).toMatchObject({
        status: 'rolled-back',
        releaseId: fx.releases.get('gen-rc4')!.releaseId,
        releaseGeneration: 3,
      });
      const restored = readDshKernelBase({ dbPath: fx.dbPath, pin: kernelPin(RC4!) });
      expect(restored.content.byteLength).toBe(RC4!.byteSize);
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: fx.releases.get('gen-rc4')!.releaseId,
        releaseGeneration: 3,
      });
    } finally {
      cleanupFixture(fx);
    }
  });

  test('B4: a forward roll refused mid-flight converges without a half-upgraded state', () => {
    const fx = makeKernelFixture();
    try {
      registerKernelRelease(fx, { label: 'gen-rc4', kernel: RC4! });
      registerKernelRelease(fx, { label: 'gen-rc5', kernel: RC5! });
      activate(fx, 'gen-rc4');

      const newBasePath = fx.kernelBasePaths.get(RC5!.version)!;
      const pristine = readFileSync(newBasePath);
      appendFileSync(newBasePath, Buffer.from('\n', 'utf8'));
      const tamperedSnapshot = catalogSnapshot(fx);

      const err = catchContractError(() => activate(fx, 'gen-rc5'));
      expect(err.message).toMatch(/DSH kernel artifact digest mismatch|byte size mismatch/);
      expect(catalogSnapshot(fx)).toBe(tamperedSnapshot);
      expect(getReleaseStatus({ dbPath: fx.dbPath, appId: APP_ID, environment: ENVIRONMENT })).toMatchObject({
        activeReleaseId: fx.releases.get('gen-rc4')!.releaseId,
        releaseGeneration: 1,
      });
      expect(resolveActiveEntry(fx.dbPath, SERVER_ORIGIN)).toMatchObject({ status: 'ok' });

      writeFileSync(newBasePath, pristine);
      expect(activate(fx, 'gen-rc5')).toMatchObject({
        releaseGeneration: 2,
        activeReleaseId: fx.releases.get('gen-rc5')!.releaseId,
      });
      expect(readDshKernelBase({ dbPath: fx.dbPath, pin: kernelPin(RC4!) }).content.byteLength).toBe(RC4!.byteSize);
      expect(rollbackTo(fx, 'gen-rc4', 2)).toMatchObject({
        status: 'rolled-back',
        releaseId: fx.releases.get('gen-rc4')!.releaseId,
        releaseGeneration: 3,
      });
    } finally {
      cleanupFixture(fx);
    }
  });

  test('B3 supplement: a size-drifted rollback target kernel base refuses with the pointer kept', () => {
    const fx = makeKernelFixture();
    try {
      registerKernelRelease(fx, { label: 'gen-rc4', kernel: RC4! });
      registerKernelRelease(fx, { label: 'gen-rc5', kernel: RC5! });
      activate(fx, 'gen-rc4');
      activate(fx, 'gen-rc5');

      const oldBasePath = fx.kernelBasePaths.get(RC4!.version)!;
      const pristine = readFileSync(oldBasePath);
      writeFileSync(oldBasePath, Buffer.concat([pristine, Buffer.from('drift', 'utf8')]));
      const tamperedSnapshot = catalogSnapshot(fx);

      const err = catchContractError(() => rollbackTo(fx, 'gen-rc4', 2));
      expect(err.message).toMatch(/byte size mismatch/);
      expect(catalogSnapshot(fx)).toBe(tamperedSnapshot);

      truncateSync(oldBasePath, pristine.byteLength);
      writeFileSync(oldBasePath, pristine);
      expect(rollbackTo(fx, 'gen-rc4', 2)).toMatchObject({ status: 'rolled-back', releaseGeneration: 3 });
    } finally {
      cleanupFixture(fx);
    }
  });
});
