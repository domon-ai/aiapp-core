import { expect, test } from '@playwright/test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { auditAssembledRelease } from '../src/build/release-audit.js';
import { ContractError } from '../src/contracts/index.js';
import { readVendorKernelManifest, SUPPORTED_DSH_KERNELS } from '../src/control/kernel-admin.js';
import {
  loadStagingTopologyArtifact,
  loadWranglerStagingConfigFile,
} from '../src/control/staging-config.js';

test.describe('release-audit, staging-config, and kernel-admin lstatSync fail-closed adversarial', () => {
  test('auditAssembledRelease rejects symlinked lock.json fail-closed', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'aiapp-core-release-audit-lstat-'));
    try {
      const workDir = join(scratch, 'work');
      mkdirSync(join(workDir, 'artifacts'), { recursive: true });
      const realLock = join(scratch, 'real-lock.json');
      writeFileSync(realLock, '{}', 'utf8');
      symlinkSync(realLock, join(workDir, 'lock.json'));

      expect(() => auditAssembledRelease({ workDir })).toThrow(ContractError);
      expect(() => auditAssembledRelease({ workDir })).toThrow(/regular non-symlink file/);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('loadWranglerStagingConfigFile and loadStagingTopologyArtifact reject symlinks fail-closed', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'aiapp-core-staging-lstat-'));
    try {
      const realWrangler = join(scratch, 'real-wrangler.jsonc');
      writeFileSync(realWrangler, '{}', 'utf8');
      const symlinkWrangler = join(scratch, 'symlink-wrangler.jsonc');
      symlinkSync(realWrangler, symlinkWrangler);

      expect(() => loadWranglerStagingConfigFile(symlinkWrangler)).toThrow(ContractError);
      expect(() => loadWranglerStagingConfigFile(symlinkWrangler)).toThrow(/regular non-symlink file/);

      const realTopo = join(scratch, 'real-topo.json');
      writeFileSync(realTopo, '{}', 'utf8');
      const symlinkTopo = join(scratch, 'symlink-topo.json');
      symlinkSync(realTopo, symlinkTopo);

      expect(() => loadStagingTopologyArtifact(symlinkTopo)).toThrow(ContractError);
      expect(() => loadStagingTopologyArtifact(symlinkTopo)).toThrow(/regular non-symlink file/);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('readVendorKernelManifest rejects symlinked MANIFEST.json fail-closed', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'aiapp-core-kernel-manifest-lstat-'));
    try {
      const vendorDir = join(scratch, 'vendor');
      mkdirSync(vendorDir, { recursive: true });
      const realManifest = join(scratch, 'real-manifest.json');
      writeFileSync(realManifest, '{}', 'utf8');
      symlinkSync(realManifest, join(vendorDir, 'MANIFEST.json'));

      const version = SUPPORTED_DSH_KERNELS[0]!.version;
      expect(() => readVendorKernelManifest(version, vendorDir)).toThrow(ContractError);
      expect(() => readVendorKernelManifest(version, vendorDir)).toThrow(/regular non-symlink file/);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
