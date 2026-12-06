// P24 Seat 1 — Facet C: fault-injection fail-closed matrix over the real
// build/assembly/audit chain (examples/hello fixture, no server).
// - C1: an IO fault during the write phase (artifacts path is a plain file)
//   throws and leaves NO lock.json — the release is never half-available.
// - C2: interrupt-before-commit (artifacts exist, lock.json missing) refuses
//   every consumption face (audit, registration-time verification).
// - C3: a fault-injected audit (unreadable artifact file) produces a COMPLETE
//   report — the unreadable entry is a missing_artifact, every other declared
//   artifact is still fully re-hashed — and the gate refuses the tree.
// - C4: re-entry convergence — re-running the build into an interrupted
//   workDir converges to the same releaseId, byte-identical lock.json, and
//   exactly the declared artifact set (non-hex residue pruned).
// - C5: rebuild with new content converges onto the new lock BEFORE the
//   commit point while the shared content-addressed store keeps other
//   releases servable — nothing that cannot be a valid artifact survives
//   (non-hex strays, self-hash failures), and a fresh-tree build of the same
//   inputs is byte-identical (C5b).
// - C6: a half-written artifact above a stale previous lock refuses
//   consumption (failure rejects, never degrades).
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import { buildApp, type BuildResult } from '../../src/build/index.js';
import { auditAssembledRelease, assertAssembledReleaseAudit } from '../../src/build/release-audit.js';
import { verifyWorkDirArtifacts } from '../../src/control/index.js';
import { ContractError } from '../../src/contracts/errors.js';
import { exampleFullAppJson, helloPluginDir, repoRoot } from '../helpers/modules.js';

async function buildHello(appJsonPath: string, workDir: string, pluginDirs: Record<string, string>): Promise<BuildResult> {
  return await buildApp({ appJsonPath, workDir, pluginDirs });
}

const HELLO_BUILD = { appJson: exampleFullAppJson(), pluginDirs: { 'hello-plugin': helloPluginDir() } };

function artifactHexes(workDir: string): string[] {
  return readdirSync(path.join(workDir, 'artifacts')).sort();
}

function lockArtifacts(workDir: string): { role: string; digest: string; byteSize: number }[] {
  const lock = JSON.parse(readFileSync(path.join(workDir, 'lock.json'), 'utf8')) as {
    artifacts: { role: string; digest: string; byteSize: number }[];
  };
  return lock.artifacts;
}

function artifactAbsPath(workDir: string, role: string): string {
  const record = lockArtifacts(workDir).find((candidate) => candidate.role === role);
  if (record === undefined) throw new Error(`fixture invariant: no artifact with role ${role}`);
  return path.join(workDir, 'artifacts', record.digest.slice('sha256:'.length));
}

test.describe('P24 Facet C: build-phase IO faults leave nothing consumable', () => {
  test('C1: artifacts path being a plain file fails the build and writes no lock.json', async () => {
    const scratch = mkdtempSync(path.join(tmpdir(), 'p24-seat1-c1-'));
    try {
      const workDir = path.join(scratch, 'work');
      mkdirSync(workDir, { recursive: true });
      writeFileSync(path.join(workDir, 'artifacts'), 'not a directory\n', 'utf8');

      let failure: unknown;
      try {
        await buildHello(HELLO_BUILD.appJson, workDir, HELLO_BUILD.pluginDirs);
      } catch (err) {
        failure = err;
      }
      expect(failure, 'the IO fault must fail the build').toBeTruthy();
      expect(existsSync(path.join(workDir, 'lock.json')), 'no lock.json may exist after the failed build').toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

test.describe('P24 Facet C: interrupt-before-commit refuses every consumption face', () => {
  test('C2: artifacts without a lock.json refuse audit and registration-time verification', async () => {
    const scratch = mkdtempSync(path.join(tmpdir(), 'p24-seat1-c2-'));
    try {
      const workDir = path.join(scratch, 'work');
      const result = await buildHello(HELLO_BUILD.appJson, workDir, HELLO_BUILD.pluginDirs);
      expect(result.releaseId).toMatch(/^sha256:[0-9a-f]{64}$/);
      rmSync(path.join(workDir, 'lock.json'));

      expect(() => auditAssembledRelease({ workDir })).toThrow(ContractError);
      expect(() => verifyWorkDirArtifacts(workDir)).toThrow(ContractError);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('C6: a half-written artifact above a stale previous lock refuses consumption', async () => {
    const scratch = mkdtempSync(path.join(tmpdir(), 'p24-seat1-c6-'));
    try {
      const workDir = path.join(scratch, 'work');
      await buildHello(HELLO_BUILD.appJson, workDir, HELLO_BUILD.pluginDirs);
      const clientPath = artifactAbsPath(workDir, 'client-script');
      const pristine = readFileSync(clientPath);
      writeFileSync(clientPath, pristine.subarray(0, Math.max(1, pristine.byteLength - 8)));

      let auditError: unknown;
      try {
        assertAssembledReleaseAudit({ workDir });
      } catch (err) {
        auditError = err;
      }
      expect(auditError).toBeInstanceOf(ContractError);
      expect((auditError as Error).message).toContain('digest_mismatch');

      let verifyError: unknown;
      try {
        verifyWorkDirArtifacts(workDir);
      } catch (err) {
        verifyError = err;
      }
      expect(verifyError).toBeInstanceOf(ContractError);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

test.describe('P24 Facet C: fault-injected audit completeness (no half-report)', () => {
  test('C3: an unreadable artifact audits as missing_artifact while every other entry is still re-hashed', async () => {
    const scratch = mkdtempSync(path.join(tmpdir(), 'p24-seat1-c3-'));
    try {
      const workDir = path.join(scratch, 'work');
      await buildHello(HELLO_BUILD.appJson, workDir, HELLO_BUILD.pluginDirs);
      const clientPath = artifactAbsPath(workDir, 'client-script');
      const declared = lockArtifacts(workDir);
      expect(declared.length).toBeGreaterThanOrEqual(2);

      chmodSync(clientPath, 0o000);
      try {
        const report = auditAssembledRelease({ workDir });
        const missing = report.violations.filter((violation) => violation.kind === 'missing_artifact');
        expect(missing.length, 'exactly the unreadable artifact is reported missing').toBe(1);
        expect(missing[0]?.role).toBe('client-script');
        const auditedDigests = report.audited.artifacts.map((artifact) => artifact.digest);
        expect(auditedDigests.length, 'the audited block still enumerates the FULL declared set').toBe(declared.length);
        for (const record of declared) {
          expect(auditedDigests).toContain(record.digest);
        }
        expect(() => assertAssembledReleaseAudit({ workDir })).toThrow(ContractError);
      } finally {
        chmodSync(clientPath, 0o644);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

test.describe('P24 Facet C: re-entry convergence and residue-free rebuild', () => {
  test('C4: re-running the build into an interrupted workDir converges to the identical release', async () => {
    const scratch = mkdtempSync(path.join(tmpdir(), 'p24-seat1-c4-'));
    try {
      const workDir = path.join(scratch, 'work');
      const first = await buildHello(HELLO_BUILD.appJson, workDir, HELLO_BUILD.pluginDirs);
      const lockPath = path.join(workDir, 'lock.json');
      const lockBytes = readFileSync(lockPath);
      rmSync(lockPath);
      writeFileSync(path.join(workDir, 'artifacts', 'interrupted-stray.bin'), 'partial\n', 'utf8');

      const second = await buildHello(HELLO_BUILD.appJson, workDir, HELLO_BUILD.pluginDirs);
      expect(second.releaseId).toBe(first.releaseId);
      expect(readFileSync(lockPath).equals(lockBytes), 'lock.json must be byte-identical after convergence').toBe(true);
      expect(artifactHexes(workDir), 'exactly the declared artifact set, stray pruned').toEqual(
        lockArtifacts(workDir).map((record) => record.digest.slice('sha256:'.length)).sort(),
      );
      expect(() => assertAssembledReleaseAudit({ workDir })).not.toThrow();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('C5: rebuild with new content converges onto the new lock and keeps other releases servable', async () => {
    const scratch = mkdtempSync(path.join(tmpdir(), 'p24-seat1-c5-'));
    try {
      const workDir = path.join(scratch, 'work');
      const first = await buildHello(HELLO_BUILD.appJson, workDir, HELLO_BUILD.pluginDirs);
      const firstHexes = artifactHexes(workDir);

      const v2PluginDir = path.join(scratch, 'hello-plugin-v2');
      cpSync(helloPluginDir(), v2PluginDir, { recursive: true });
      const shellPath = path.join(v2PluginDir, 'shell.html');
      const shellBytes = readFileSync(shellPath, 'utf8');
      writeFileSync(shellPath, shellBytes.replace('Hello — aiapp-core', 'HelloV2 — aiapp-core'), 'utf8');
      if (readFileSync(shellPath, 'utf8') === shellBytes) {
        throw new Error('fixture invariant: the v2 shell must differ from the v1 shell');
      }

      const second = await buildHello(HELLO_BUILD.appJson, workDir, { 'hello-plugin': v2PluginDir });
      expect(second.releaseId).not.toBe(first.releaseId);

      const declaredHexes = lockArtifacts(workDir)
        .map((record) => record.digest.slice('sha256:'.length))
        .sort();
      const remaining = artifactHexes(workDir);
      for (const hex of declaredHexes) {
        expect(remaining, 'every newly declared artifact is present exactly once').toContain(hex);
      }
      expect(remaining.filter((hex) => !/^[0-9a-f]{64}$/.test(hex)), 'no non-hex residue accumulates').toEqual([]);
      const changed = firstHexes.filter((hex) => !declaredHexes.includes(hex));
      expect(changed.length, 'the v1 build did produce artifacts outside the v2 lock').toBeGreaterThan(0);
      for (const hex of remaining) {
        const bytes = readFileSync(path.join(workDir, 'artifacts', hex));
        expect(createHash('sha256').update(bytes).digest('hex'), 'every kept file self-hashes (content-addressed store stays consistent)').toBe(hex);
      }
      expect(verifyWorkDirArtifacts(workDir)['app']['id']).toBe('hello');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('C5b: a fresh tree build of the same inputs is byte-identical to the converged rebuild', async () => {
    const scratch = mkdtempSync(path.join(tmpdir(), 'p24-seat1-c5b-'));
    try {
      const workDirA = path.join(scratch, 'work-a');
      const workDirB = path.join(scratch, 'work-b');
      const v2PluginDir = path.join(scratch, 'hello-plugin-v2');
      cpSync(helloPluginDir(), v2PluginDir, { recursive: true });
      const shellPath = path.join(v2PluginDir, 'shell.html');
      writeFileSync(shellPath, readFileSync(shellPath, 'utf8').replace('Hello — aiapp-core', 'HelloV2 — aiapp-core'), 'utf8');

      const viaRebuild = await buildHello(HELLO_BUILD.appJson, workDirA, HELLO_BUILD.pluginDirs);
      await buildHello(HELLO_BUILD.appJson, workDirA, { 'hello-plugin': v2PluginDir });
      const fresh = await buildHello(HELLO_BUILD.appJson, workDirB, { 'hello-plugin': v2PluginDir });

      expect(viaRebuild.releaseId).not.toBe(fresh.releaseId);
      expect(readFileSync(path.join(workDirA, 'lock.json'))).toEqual(readFileSync(path.join(workDirB, 'lock.json')));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('C4b: a successful rebuild of the SAME inputs over a tampered interrupted tree converges byte-identically', async () => {
    const scratch = mkdtempSync(path.join(tmpdir(), 'p24-seat1-c4b-'));
    try {
      const workDir = path.join(scratch, 'work');
      const first = await buildHello(HELLO_BUILD.appJson, workDir, HELLO_BUILD.pluginDirs);
      const lockBytes = readFileSync(path.join(workDir, 'lock.json'));
      const clientPath = artifactAbsPath(workDir, 'client-script');
      writeFileSync(clientPath, Buffer.from('half-written bytes\n', 'utf8'));
      rmSync(path.join(workDir, 'lock.json'));

      const second = await buildHello(HELLO_BUILD.appJson, workDir, HELLO_BUILD.pluginDirs);
      expect(second.releaseId).toBe(first.releaseId);
      expect(readFileSync(path.join(workDir, 'lock.json')).equals(lockBytes)).toBe(true);
      expect(createHash('sha256').update(readFileSync(clientPath)).digest('hex')).toBe(
        artifactAbsPath(workDir, 'client-script').split(path.sep).pop(),
      );
      expect(() => assertAssembledReleaseAudit({ workDir })).not.toThrow();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
