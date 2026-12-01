// DSH minimal kernel base administration:
// - prepareDshKernel: verify distilled vendor base.mjs (or explicit sourcePath)
//   against pinned SHA-256 & byte size, reject SDK digest masquerading as
//   runtime artifact, copy to <workDir>/kernels/<version>/base.mjs, and record
//   in dsh_kernel_bases.
// - readDshKernelBase: strictly read-only lookup from dsh_kernel_bases + disk
//   byte/SHA-256 verification.
// - requireVerifiedDshKernelBaseForLock: gate for initHello, prepareActivation,
//   and activateRelease when lock.dshKernel is present.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { ContractError, digestOf } from '../contracts/index.js';
import type { CompositionLock, Digest, DshKernelPin } from '../contracts/index.js';
import { runMigrations } from './index.js';
import { ReleaseLockTimeoutError } from './release-admin.js';

const DEFAULT_BUSY_TIMEOUT_MS = 2000;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

export interface SupportedDshKernelEntry {
  upstreamTag: string;
  version: string;
  commit: string;
  pluginInterfaceVersion: number;
  runtimeArtifactSha256: Digest;
  sdkSha256: Digest;
  byteSize: number;
  vendorRelativePath: string;
}

export const SUPPORTED_DSH_KERNELS: readonly SupportedDshKernelEntry[] = [
  {
    upstreamTag: 'dsh-v0.2.2-rc.4',
    version: '0.2.2-rc.4',
    commit: '3f321d32bfe382212a8ed8785c1d47a5a300aa23',
    pluginInterfaceVersion: 1,
    runtimeArtifactSha256: 'sha256:3db187610e8a1d2d7b25feb58ed98aeedb6cac1ae8834029b05ef81b2b80e0b8',
    sdkSha256: 'sha256:007ab5b09cfd0b4b361d89025af8d934b4887dd6e4d21ee2183cb6f3f51154b1',
    byteSize: 109798,
    vendorRelativePath: '0.2.2-rc.4/base.mjs',
  },
];

export interface PrepareDshKernelOptions {
  dbPath: string;
  workDir: string;
  version?: string;
  sourcePath?: string;
  busyTimeoutMs?: number;
}

export interface PrepareDshKernelResult {
  created: boolean;
  version: string;
  upstreamTag: string;
  commit: string;
  pluginInterfaceVersion: number;
  runtimeArtifactSha256: Digest;
  sdkSha256: Digest;
  byteSize: number;
  artifactPath: string;
}

export interface ReadDshKernelBaseOptions {
  dbPath: string;
  pin: DshKernelPin;
}

export interface DshKernelBaseRecord {
  pin: DshKernelPin;
  content: Buffer;
  artifactPath: string;
}

export interface ListedDshKernelBase {
  version: string;
  upstreamTag: string;
  commit: string;
  pluginInterfaceVersion: number;
  runtimeArtifactSha256: Digest;
  sdkSha256: Digest;
  byteSize: number;
  artifactPath: string;
  createdAt: string;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function validateBusyTimeoutMs(busyTimeoutMs: number | undefined, operation: string): number {
  if (busyTimeoutMs === undefined) return DEFAULT_BUSY_TIMEOUT_MS;
  if (typeof busyTimeoutMs !== 'number' || !Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new ContractError(
      `${operation}: busyTimeoutMs must be a non-negative safe integer, got ${String(busyTimeoutMs)}`,
    );
  }
  return busyTimeoutMs;
}

function isSqliteBusyError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;
  const record = err as Record<string, unknown>;
  const errcode = record['errcode'];
  if (typeof errcode === 'number' && (errcode === 5 || (errcode & 0xff) === 5)) {
    return true;
  }
  if (record['code'] === 'SQLITE_BUSY') return true;
  const errstr = record['errstr'];
  if (typeof errstr === 'string' && /database is locked/i.test(errstr)) {
    return true;
  }
  const message = err instanceof Error ? err.message : record['message'];
  if (typeof message === 'string' && (/database is locked/i.test(message) || /SQLITE_BUSY/i.test(message))) {
    return true;
  }
  return false;
}

function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec('ROLLBACK');
  } catch {
    // Transaction may already be gone.
  }
}

function vendorKernelRoot(): string {
  return fileURLToPath(new URL('../../vendor/dsh-kernel', import.meta.url));
}

function findSupportedKernel(version: string, operation: string): SupportedDshKernelEntry {
  const entry = SUPPORTED_DSH_KERNELS.find((k) => k.version === version);
  if (entry === undefined) {
    throw new ContractError(
      `${operation}: unsupported DSH kernel version "${version}" (supported: ${SUPPORTED_DSH_KERNELS.map((k) => k.version).join(', ')})`,
    );
  }
  return entry;
}

function readAndVerifyKernelFile(
  filePath: string,
  expectedSha: Digest,
  expectedByteSize: number,
  forbiddenSdkSha: Digest | undefined,
  operation: string,
): Buffer {
  if (!existsSync(filePath)) {
    throw new ContractError(`${operation}: DSH kernel base file missing at ${filePath}`);
  }
  let stat: Stats;
  try {
    stat = statSync(filePath);
  } catch (err) {
    throw new ContractError(`${operation}: cannot stat DSH kernel base at ${filePath}: ${errText(err)}`);
  }
  if (!stat.isFile()) {
    throw new ContractError(`${operation}: DSH kernel base path is not a regular file: ${filePath}`);
  }
  const bytes = readFileSync(filePath);
  const actualSha = digestOf(bytes);
  if (
    (forbiddenSdkSha !== undefined && actualSha === forbiddenSdkSha) ||
    SUPPORTED_DSH_KERNELS.some((k) => k.sdkSha256 === actualSha)
  ) {
    throw new ContractError(
      `${operation}: artifact at ${filePath} has SDK digest ${actualSha}; SDK artifact cannot be used as DSH runtime kernel base`,
    );
  }
  if (stat.size !== expectedByteSize || bytes.byteLength !== expectedByteSize) {
    throw new ContractError(
      `${operation}: DSH kernel base byte size mismatch at ${filePath}: expected ${expectedByteSize}, found ${bytes.byteLength}`,
    );
  }
  if (actualSha !== expectedSha) {
    throw new ContractError(
      `${operation}: DSH kernel base digest mismatch at ${filePath}: expected ${expectedSha}, got ${actualSha}`,
    );
  }
  return bytes;
}

export function prepareDshKernel(opts: PrepareDshKernelOptions): PrepareDshKernelResult {
  const { dbPath, workDir } = opts;
  const version = opts.version ?? SUPPORTED_DSH_KERNELS[0]!.version;
  const busyTimeoutMs = validateBusyTimeoutMs(opts.busyTimeoutMs, 'prepareDshKernel');
  const entry = findSupportedKernel(version, 'prepareDshKernel');

  const srcPath = opts.sourcePath ?? join(vendorKernelRoot(), entry.vendorRelativePath);
  const bytes = readAndVerifyKernelFile(
    srcPath,
    entry.runtimeArtifactSha256,
    entry.byteSize,
    entry.sdkSha256,
    'prepareDshKernel',
  );

  const destPath = join(workDir, 'kernels', entry.version, 'base.mjs');
  if (existsSync(destPath)) {
    readAndVerifyKernelFile(
      destPath,
      entry.runtimeArtifactSha256,
      entry.byteSize,
      entry.sdkSha256,
      'prepareDshKernel',
    );
  } else {
    mkdirSync(dirname(destPath), { recursive: true });
    writeFileSync(destPath, bytes);
  }

  try {
    runMigrations(dbPath, undefined, busyTimeoutMs);
  } catch (err) {
    if (isSqliteBusyError(err)) {
      throw new ReleaseLockTimeoutError('prepareDshKernel', busyTimeoutMs, err);
    }
    throw err;
  }

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    try {
      db.exec('BEGIN IMMEDIATE');
      const existing = db
        .prepare(
          `SELECT upstream_tag AS upstreamTag,
                  plugin_interface_version AS pluginInterfaceVersion,
                  sdk_sha256 AS sdkSha256,
                  byte_size AS byteSize,
                  artifact_path AS artifactPath
           FROM dsh_kernel_bases
           WHERE version = ? AND commit_sha = ? AND runtime_artifact_sha256 = ?`,
        )
        .get(entry.version, entry.commit, entry.runtimeArtifactSha256);

      let created = false;
      if (existing !== undefined) {
        const matches =
          existing['upstreamTag'] === entry.upstreamTag &&
          Number(existing['pluginInterfaceVersion']) === entry.pluginInterfaceVersion &&
          existing['sdkSha256'] === entry.sdkSha256 &&
          Number(existing['byteSize']) === entry.byteSize;
        if (!matches) {
          throw new ContractError(
            `prepareDshKernel: dsh_kernel_bases row for ${entry.version} (${entry.commit}) conflicts with expected metadata`,
          );
        }
        if (existing['artifactPath'] !== destPath) {
          db.prepare(
            `UPDATE dsh_kernel_bases
             SET artifact_path = ?
             WHERE version = ? AND commit_sha = ? AND runtime_artifact_sha256 = ?`,
          ).run(destPath, entry.version, entry.commit, entry.runtimeArtifactSha256);
        }
      } else {
        const now = new Date().toISOString();
        db.prepare(
          `INSERT INTO dsh_kernel_bases(
             version, upstream_tag, commit_sha, plugin_interface_version,
             runtime_artifact_sha256, sdk_sha256, byte_size, artifact_path, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          entry.version,
          entry.upstreamTag,
          entry.commit,
          entry.pluginInterfaceVersion,
          entry.runtimeArtifactSha256,
          entry.sdkSha256,
          entry.byteSize,
          destPath,
          now,
        );
        created = true;
      }
      db.exec('COMMIT');
      return {
        created,
        version: entry.version,
        upstreamTag: entry.upstreamTag,
        commit: entry.commit,
        pluginInterfaceVersion: entry.pluginInterfaceVersion,
        runtimeArtifactSha256: entry.runtimeArtifactSha256,
        sdkSha256: entry.sdkSha256,
        byteSize: entry.byteSize,
        artifactPath: destPath,
      };
    } catch (err) {
      rollbackQuietly(db);
      if (isSqliteBusyError(err)) {
        throw new ReleaseLockTimeoutError('prepareDshKernel', busyTimeoutMs, err);
      }
      throw err;
    }
  } finally {
    db.close();
  }
}

export function readDshKernelBase(opts: ReadDshKernelBaseOptions): DshKernelBaseRecord {
  const { dbPath, pin } = opts;
  if (pin.sdkSha256 !== undefined && pin.sdkSha256 === pin.runtimeArtifactSha256) {
    throw new ContractError(
      `readDshKernelBase: sdkSha256 cannot equal runtimeArtifactSha256 (${pin.runtimeArtifactSha256})`,
    );
  }
  if (SUPPORTED_DSH_KERNELS.some((k) => k.sdkSha256 === pin.runtimeArtifactSha256)) {
    throw new ContractError(
      `readDshKernelBase: runtimeArtifactSha256 ${pin.runtimeArtifactSha256} is an SDK digest, not a runtime kernel base`,
    );
  }
  if (!existsSync(dbPath)) {
    throw new ContractError(`readDshKernelBase: catalog database does not exist at ${dbPath}`);
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db
      .prepare(
        `SELECT upstream_tag AS upstreamTag,
                plugin_interface_version AS pluginInterfaceVersion,
                sdk_sha256 AS sdkSha256,
                byte_size AS byteSize,
                artifact_path AS artifactPath
         FROM dsh_kernel_bases
         WHERE version = ? AND commit_sha = ? AND runtime_artifact_sha256 = ?`,
      )
      .get(pin.version, pin.commit, pin.runtimeArtifactSha256);

    if (row === undefined) {
      throw new ContractError(
        `readDshKernelBase: DSH kernel ${pin.version} (${pin.commit}, ${pin.runtimeArtifactSha256}) is not prepared in catalog; run scripts/kernel-admin.ts prepare first`,
      );
    }

    const upstreamTag = row['upstreamTag'];
    const iface = Number(row['pluginInterfaceVersion']);
    const sdkSha256 = row['sdkSha256'];
    const byteSize = Number(row['byteSize']);
    const artifactPath = row['artifactPath'];

    if (
      typeof upstreamTag !== 'string' ||
      !Number.isSafeInteger(iface) ||
      typeof sdkSha256 !== 'string' ||
      !DIGEST_RE.test(sdkSha256) ||
      !Number.isSafeInteger(byteSize) ||
      byteSize < 0 ||
      typeof artifactPath !== 'string'
    ) {
      throw new ContractError(`readDshKernelBase: corrupt dsh_kernel_bases row for ${pin.version}`);
    }

    if (upstreamTag !== pin.upstreamTag || iface !== pin.pluginInterfaceVersion) {
      throw new ContractError(
        `readDshKernelBase: metadata mismatch for ${pin.version}: expected (${pin.upstreamTag}, v${pin.pluginInterfaceVersion}), found (${upstreamTag}, v${iface})`,
      );
    }
    if (sdkSha256 === pin.runtimeArtifactSha256) {
      throw new ContractError(
        `readDshKernelBase: catalog row has sdk_sha256 equal to runtime_artifact_sha256 (${sdkSha256})`,
      );
    }
    if (pin.sdkSha256 !== undefined && sdkSha256 !== pin.sdkSha256) {
      throw new ContractError(
        `readDshKernelBase: sdkSha256 mismatch for ${pin.version}: expected ${pin.sdkSha256}, found ${sdkSha256}`,
      );
    }

    const content = readAndVerifyKernelFile(
      artifactPath,
      pin.runtimeArtifactSha256,
      byteSize,
      sdkSha256 as Digest,
      'readDshKernelBase',
    );
    return { pin, content, artifactPath };
  } finally {
    db.close();
  }
}

export function listDshKernelBases(dbPath: string): ListedDshKernelBase[] {
  if (!existsSync(dbPath)) {
    throw new ContractError(`listDshKernelBases: catalog database does not exist at ${dbPath}`);
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const hasTable = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dsh_kernel_bases'`)
      .get();
    if (hasTable === undefined) return [];
    return db
      .prepare(
        `SELECT version,
                upstream_tag AS upstreamTag,
                commit_sha AS commitSha,
                plugin_interface_version AS pluginInterfaceVersion,
                runtime_artifact_sha256 AS runtimeArtifactSha256,
                sdk_sha256 AS sdkSha256,
                byte_size AS byteSize,
                artifact_path AS artifactPath,
                created_at AS createdAt
         FROM dsh_kernel_bases
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all()
      .map((row) => ({
        version: String(row['version']),
        upstreamTag: String(row['upstreamTag']),
        commit: String(row['commitSha']),
        pluginInterfaceVersion: Number(row['pluginInterfaceVersion']),
        runtimeArtifactSha256: String(row['runtimeArtifactSha256']) as Digest,
        sdkSha256: String(row['sdkSha256']) as Digest,
        byteSize: Number(row['byteSize']),
        artifactPath: String(row['artifactPath']),
        createdAt: String(row['createdAt']),
      }));
  } finally {
    db.close();
  }
}

export function requireVerifiedDshKernelBaseForLock(
  db: DatabaseSync,
  lock: CompositionLock,
  workDir: string,
  operation: string,
): void {
  const pin = lock.dshKernel;
  if (pin === undefined) return;

  if (pin.sdkSha256 !== undefined && pin.sdkSha256 === pin.runtimeArtifactSha256) {
    throw new ContractError(
      `${operation}: lock.dshKernel.sdkSha256 cannot equal runtimeArtifactSha256 (${pin.runtimeArtifactSha256})`,
    );
  }
  if (SUPPORTED_DSH_KERNELS.some((k) => k.sdkSha256 === pin.runtimeArtifactSha256)) {
    throw new ContractError(
      `${operation}: lock.dshKernel.runtimeArtifactSha256 ${pin.runtimeArtifactSha256} is an SDK digest, not a runtime kernel base`,
    );
  }

  const kernelArtifact = lock.artifacts.find((a) => a.role === 'dsh-kernel-base');
  if (kernelArtifact === undefined || kernelArtifact.digest !== pin.runtimeArtifactSha256) {
    throw new ContractError(
      `${operation}: lock.artifacts is missing dsh-kernel-base matching ${pin.runtimeArtifactSha256}`,
    );
  }

  const hex = kernelArtifact.digest.slice('sha256:'.length);
  const workDirArtifactPath = join(workDir, 'artifacts', hex);
  readAndVerifyKernelFile(
    workDirArtifactPath,
    pin.runtimeArtifactSha256,
    kernelArtifact.byteSize,
    pin.sdkSha256,
    operation,
  );

  const row = db
    .prepare(
      `SELECT upstream_tag AS upstreamTag,
              plugin_interface_version AS pluginInterfaceVersion,
              sdk_sha256 AS sdkSha256,
              byte_size AS byteSize,
              artifact_path AS artifactPath
       FROM dsh_kernel_bases
       WHERE version = ? AND commit_sha = ? AND runtime_artifact_sha256 = ?`,
    )
    .get(pin.version, pin.commit, pin.runtimeArtifactSha256);

  if (row === undefined) {
    throw new ContractError(
      `${operation}: DSH kernel ${pin.version} (${pin.commit}, ${pin.runtimeArtifactSha256}) is not registered in dsh_kernel_bases`,
    );
  }

  const upstreamTag = row['upstreamTag'];
  const iface = Number(row['pluginInterfaceVersion']);
  const sdkSha256 = row['sdkSha256'];
  const byteSize = Number(row['byteSize']);
  const dbArtifactPath = row['artifactPath'];

  if (
    upstreamTag !== pin.upstreamTag ||
    iface !== pin.pluginInterfaceVersion ||
    typeof sdkSha256 !== 'string' ||
    sdkSha256 === pin.runtimeArtifactSha256 ||
    (pin.sdkSha256 !== undefined && sdkSha256 !== pin.sdkSha256) ||
    typeof dbArtifactPath !== 'string'
  ) {
    throw new ContractError(
      `${operation}: dsh_kernel_bases metadata mismatch for DSH kernel ${pin.version}`,
    );
  }

  readAndVerifyKernelFile(
    dbArtifactPath,
    pin.runtimeArtifactSha256,
    byteSize,
    sdkSha256 as Digest,
    operation,
  );
}
