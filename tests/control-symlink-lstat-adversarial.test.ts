import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { verifyLockArtifacts, verifyWorkDirArtifacts } from '../src/control/index.js';
import { ContractError, type CompositionLock, type Digest } from '../src/contracts/index.js';

function sha256Digest(bytes: Buffer): Digest {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}` as Digest;
}

test.describe('control index & kernel-admin lstatSync symlink rejection', () => {
  test('verifyLockArtifacts refuses symlinked artifact even when target hash matches', () => {
    const dir = mkdtempSync(join(tmpdir(), 'core-lock-symlink-'));
    try {
      const outsideFile = join(dir, 'outside.js');
      const bytes = Buffer.from('export default {};\n', 'utf8');
      writeFileSync(outsideFile, bytes);
      const digest = sha256Digest(bytes);
      const hex = digest.slice('sha256:'.length);

      const workDir = join(dir, 'work');
      const artifactsDir = join(workDir, 'artifacts');
      mkdirSync(artifactsDir, { recursive: true });
      symlinkSync(outsideFile, join(artifactsDir, hex));

      const lock: CompositionLock = {
        schemaVersion: 1,
        kernel: { name: 'aiapp-core', version: '0.1.0' },
        app: { id: 'symlink-test-app', environment: 'local', domains: ['http://127.0.0.1:19940'] },
        plugins: [],
        hostInterfaceVersion: null,
        artifacts: [
          {
            role: 'client-script',
            digest,
            mediaType: 'application/javascript',
            byteSize: bytes.byteLength,
          },
        ],
      };

      expect(() => verifyLockArtifacts(workDir, lock)).toThrow(ContractError);
      expect(() => verifyLockArtifacts(workDir, lock)).toThrow(/not a regular file/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('verifyWorkDirArtifacts refuses symlinked lock.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'core-lockjson-symlink-'));
    try {
      const outsideLock = join(dir, 'outside-lock.json');
      writeFileSync(outsideLock, '{}', 'utf8');
      const workDir = join(dir, 'work');
      mkdirSync(workDir, { recursive: true });
      symlinkSync(outsideLock, join(workDir, 'lock.json'));

      expect(() => verifyWorkDirArtifacts(workDir)).toThrow(ContractError);
      expect(() => verifyWorkDirArtifacts(workDir)).toThrow(/not a regular file/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
