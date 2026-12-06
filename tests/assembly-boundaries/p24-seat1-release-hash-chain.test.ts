// P24 Seat 1 — Facet B: artifact hash chain + audit-report tamper-proofing.
// - B1: the audit report digest binds the FULL audited artifact set
//   (lock digest + every locked artifact digest), not only the violations —
//   a report cannot be spliced across different artifact sets.
// - B2: a serialized report re-verifies against the live tree
//   (verifyAssembledReleaseAuditReport); tampering the report OR the tree
//   refuses fail-closed.
// - B3: hash-algorithm confusion fails closed — a lock digest labeled with
//   anything but sha256 never audits; a report whose digest lacks the exact
//   sha256 label never verifies.
// - B4: service-period re-verification — HostExecutor re-reads and re-verifies
//   the host artifact on EVERY dispatch; tampering while in service rejects
//   the next dispatch (no success-path memoization).
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import { auditAssembledRelease, verifyAssembledReleaseAuditReport } from '../../src/build/release-audit.js';
import { canonicalJson, digestOfJson } from '../../src/contracts/index.js';
import { ContractError } from '../../src/contracts/errors.js';
import {
  HostArtifactDigestMismatch,
  HostExecutor,
} from '../../src/runtime/execute.js';
import { createLoaderGateway } from '../../src/runtime/loader/index.js';

interface ReleaseFixture {
  readonly workDir: string;
  readonly clientHex: string;
  readonly indexHex: string;
  readonly clientBytes: Buffer;
  cleanup(): void;
}

function sriFor(bytes: Buffer): string {
  return `sha256-${createHash('sha256').update(bytes).digest('base64')}`;
}

function writeReleaseFixture(tag: string, clientBody = 'export const client = "c";\n'): ReleaseFixture {
  const workDir = mkdtempSync(path.join(tmpdir(), `p24-seat1-hashchain-${tag}-`));
  const clientBytes = Buffer.from(clientBody, 'utf8');
  const clientHex = createHash('sha256').update(clientBytes).digest('hex');
  const indexHtmlBytes = Buffer.from(
    `<!doctype html><html><head></head><body><script type="module" src="/assets/${clientHex}.js" integrity="${sriFor(clientBytes)}"></script></body></html>`,
    'utf8',
  );
  const indexHex = createHash('sha256').update(indexHtmlBytes).digest('hex');

  const lock = {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: 'hashchain-app', environment: 'local', domains: ['http://127.0.0.1:19900'] },
    plugins: [],
    hostInterfaceVersion: null,
    artifacts: [
      { role: 'client-script', digest: `sha256:${clientHex}`, mediaType: 'text/javascript', byteSize: clientBytes.byteLength },
      { role: 'index-html', digest: `sha256:${indexHex}`, mediaType: 'text/html', byteSize: indexHtmlBytes.byteLength },
    ],
  };

  const artifactsDir = path.join(workDir, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  writeFileSync(path.join(artifactsDir, clientHex), clientBytes);
  writeFileSync(path.join(artifactsDir, indexHex), indexHtmlBytes);
  writeFileSync(path.join(workDir, 'lock.json'), `${JSON.stringify(lock, null, 2)}\n`, 'utf8');

  return {
    workDir,
    clientHex,
    indexHex,
    clientBytes,
    cleanup() {
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}

function expectedBoundDigest(report: { audited: unknown; violations: readonly unknown[] }): string {
  return digestOfJson({ audited: report.audited, violations: report.violations });
}

test.describe('P24 Facet B: audit report binds the full audited artifact set', () => {
  test('the report carries a sorted audited block (lockDigest + every locked artifact digest)', () => {
    const fx = writeReleaseFixture('audited');
    try {
      const report = auditAssembledRelease({ workDir: fx.workDir });
      expect(report.violations).toEqual([]);
      expect(report.audited.lockDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(report.audited.artifacts).toEqual([
        { role: 'client-script', digest: `sha256:${fx.clientHex}` },
        { role: 'index-html', digest: `sha256:${fx.indexHex}` },
      ]);
    } finally {
      fx.cleanup();
    }
  });

  test('the report digest is computed over {audited, violations}, not violations alone', () => {
    const fx = writeReleaseFixture('digestformula');
    try {
      const report = auditAssembledRelease({ workDir: fx.workDir });
      expect(report.digest).toBe(expectedBoundDigest(report));
      expect(report.digest).not.toBe(digestOfJson(report.violations));
    } finally {
      fx.cleanup();
    }
  });

  test('two clean trees with DIFFERENT artifact sets produce different report digests (no report splicing)', () => {
    const a = writeReleaseFixture('setA', 'export const client = "A";\n');
    const b = writeReleaseFixture('setB', 'export const client = "B";\n');
    try {
      const reportA = auditAssembledRelease({ workDir: a.workDir });
      const reportB = auditAssembledRelease({ workDir: b.workDir });
      expect(reportA.violations).toEqual([]);
      expect(reportB.violations).toEqual([]);
      expect(reportA.audited.artifacts).not.toEqual(reportB.audited.artifacts);
      expect(reportA.digest).not.toBe(reportB.digest);
    } finally {
      a.cleanup();
      b.cleanup();
    }
  });

  test('tampering one artifact byte after the audit changes the recomputed bound digest', () => {
    const fx = writeReleaseFixture('byteflip');
    try {
      const before = auditAssembledRelease({ workDir: fx.workDir });
      const clientPath = path.join(fx.workDir, 'artifacts', fx.clientHex);
      writeFileSync(clientPath, Buffer.from('export const client = "tampered";\n', 'utf8'));
      const after = auditAssembledRelease({ workDir: fx.workDir });
      expect(before.digest).not.toBe(after.digest);
      expect(after.violations.map((violation) => violation.kind)).toContain('digest_mismatch');
    } finally {
      fx.cleanup();
    }
  });

  test('byte-identical trees at different paths still produce identical reports (no path leakage)', () => {
    const a = writeReleaseFixture('pathA');
    const b = writeReleaseFixture('pathB');
    try {
      const reportA = auditAssembledRelease({ workDir: a.workDir });
      const reportB = auditAssembledRelease({ workDir: b.workDir });
      expect(JSON.stringify(reportA)).toBe(JSON.stringify(reportB));
      expect(JSON.stringify(reportA)).not.toContain(tmpdir());
    } finally {
      a.cleanup();
      b.cleanup();
    }
  });
});

test.describe('P24 Facet B: serialized report re-verification against the live tree', () => {
  test('a genuine report of the same tree verifies', () => {
    const fx = writeReleaseFixture('verifyOk');
    try {
      const report = auditAssembledRelease({ workDir: fx.workDir });
      const serialized = JSON.stringify(report) as unknown;
      expect(() => verifyAssembledReleaseAuditReport(serialized, { workDir: fx.workDir })).not.toThrow();
    } finally {
      fx.cleanup();
    }
  });

  test('a genuine report against a DIFFERENT tree refuses (audited set mismatch)', () => {
    const a = writeReleaseFixture('crossA', 'export const client = "crossA";\n');
    const b = writeReleaseFixture('crossB', 'export const client = "crossB";\n');
    try {
      const reportA = auditAssembledRelease({ workDir: a.workDir });
      expect(() =>
        verifyAssembledReleaseAuditReport(JSON.parse(JSON.stringify(reportA)) as unknown, { workDir: b.workDir }),
      ).toThrow(ContractError);
    } finally {
      a.cleanup();
      b.cleanup();
    }
  });

  test('a tampered report (edited violation list or edited digest) refuses', () => {
    const fx = writeReleaseFixture('tamperedReport');
    try {
      const report = auditAssembledRelease({ workDir: fx.workDir });

      const forgedViolations = JSON.parse(JSON.stringify(report)) as { violations: unknown[]; digest: string };
      forgedViolations.violations = [{ kind: 'undeclared_file', path: 'artifacts/injected.bin' }];
      expect(() =>
        verifyAssembledReleaseAuditReport(forgedViolations as unknown, { workDir: fx.workDir }),
      ).toThrow(ContractError);

      const forgedDigest = JSON.parse(JSON.stringify(report)) as { violations: unknown[]; digest: string };
      forgedDigest.digest = `sha256:${'f'.repeat(64)}`;
      expect(() =>
        verifyAssembledReleaseAuditReport(forgedDigest as unknown, { workDir: fx.workDir }),
      ).toThrow(ContractError);
    } finally {
      fx.cleanup();
    }
  });

  test('a tampered TREE refuses a stale clean report (service-period re-verification face)', () => {
    const fx = writeReleaseFixture('tamperedTree');
    try {
      const report = auditAssembledRelease({ workDir: fx.workDir });
      const clientPath = path.join(fx.workDir, 'artifacts', fx.clientHex);
      writeFileSync(clientPath, Buffer.concat([readFileSync(clientPath), Buffer.from('// hacked\n', 'utf8')]));
      expect(() =>
        verifyAssembledReleaseAuditReport(JSON.parse(JSON.stringify(report)) as unknown, { workDir: fx.workDir }),
      ).toThrow(ContractError);
    } finally {
      fx.cleanup();
    }
  });

  test('garbage shapes fail closed with a ContractError, never a TypeError', () => {
    const fx = writeReleaseFixture('garbage');
    try {
      for (const garbage of [null, undefined, 42, 'report', {}, { violations: [] }, { audited: {}, violations: [] }]) {
        expect(
          () => verifyAssembledReleaseAuditReport(garbage, { workDir: fx.workDir }),
          `garbage ${JSON.stringify(garbage)} must refuse`,
        ).toThrow(ContractError);
      }
    } finally {
      fx.cleanup();
    }
  });
});

test.describe('P24 Facet B: hash-algorithm confusion fails closed', () => {
  test('a lock digest labeled with another algorithm never audits', () => {
    const fx = writeReleaseFixture('md5');
    try {
      const lockPath = path.join(fx.workDir, 'lock.json');
      const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as {
        artifacts: { role: string; digest: string }[];
      };
      lock.artifacts = lock.artifacts.map((record) =>
        record.role === 'client-script'
          ? { ...record, digest: `md5:${'a'.repeat(32)}` }
          : record,
      );
      writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
      expect(() => auditAssembledRelease({ workDir: fx.workDir })).toThrow(ContractError);
      expect(() => auditAssembledRelease({ workDir: fx.workDir })).toThrow(/sha256/);
    } finally {
      fx.cleanup();
    }
  });

  test('a sha3-256-labeled lock digest is equally refused (label confusion, not just md5)', () => {
    const fx = writeReleaseFixture('sha3');
    try {
      const lockPath = path.join(fx.workDir, 'lock.json');
      const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as {
        artifacts: { role: string; digest: string }[];
      };
      lock.artifacts = lock.artifacts.map((record) =>
        record.role === 'index-html'
          ? { ...record, digest: `sha3-256:${'b'.repeat(64)}` }
          : record,
      );
      writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
      expect(() => auditAssembledRelease({ workDir: fx.workDir })).toThrow(ContractError);
    } finally {
      fx.cleanup();
    }
  });

  test('a report whose digest or lockDigest lacks the exact sha256 label never verifies', () => {
    const fx = writeReleaseFixture('label');
    try {
      const report = auditAssembledRelease({ workDir: fx.workDir });
      const stripped = JSON.parse(JSON.stringify(report)) as { digest: string; audited: { lockDigest: string } };
      stripped.digest = stripped.digest.slice('sha256:'.length);
      expect(() =>
        verifyAssembledReleaseAuditReport(stripped as unknown, { workDir: fx.workDir }),
      ).toThrow(ContractError);
      const relabeled = JSON.parse(JSON.stringify(report)) as { digest: string; audited: { lockDigest: string } };
      relabeled.audited.lockDigest = `sha3-256:${relabeled.audited.lockDigest.slice('sha256:'.length)}`;
      expect(() =>
        verifyAssembledReleaseAuditReport(relabeled as unknown, { workDir: fx.workDir }),
      ).toThrow(ContractError);
    } finally {
      fx.cleanup();
    }
  });
});

test.describe('P24 Facet B: service-period re-verification of the host artifact', () => {
  test('tampering the host artifact while the executor is in service rejects the NEXT dispatch', async () => {
    const scratch = mkdtempSync(path.join(tmpdir(), 'p24-seat1-executor-'));
    try {
      const workDir = path.join(scratch, 'work');
      const artifactsDir = path.join(workDir, 'artifacts');
      mkdirSync(artifactsDir, { recursive: true });
      const hostBytes = Buffer.from(
        'export default { services: { ping: async () => ({ ok: true }) } };\n',
        'utf8',
      );
      const hostHex = createHash('sha256').update(hostBytes).digest('hex');
      writeFileSync(path.join(artifactsDir, hostHex), hostBytes);

      const gateway = await createLoaderGateway();
      try {
        const executor = new HostExecutor({
          gateway,
          appId: 'p24-tamper',
          environment: 'local',
          kernel: 'aiapp-core@0.1.0',
          workDir,
          hostDigest: `sha256:${hostHex}`,
          hostInterfaceVersion: 1,
        });

        const first = (await executor.dispatch('ping', {})) as { ok?: boolean } | undefined;
        expect(first).toMatchObject({ ok: true });

        writeFileSync(
          path.join(artifactsDir, hostHex),
          Buffer.from('export default { services: { ping: async () => ({ ok: false }) } };\n', 'utf8'),
        );

        let rejection: unknown;
        try {
          await executor.dispatch('ping', {});
        } catch (err) {
          rejection = err;
        }
        expect(rejection, 'the next dispatch must refuse tampered in-service bytes').toBeInstanceOf(
          HostArtifactDigestMismatch,
        );
        const mismatch = rejection as HostArtifactDigestMismatch;
        expect(mismatch.expectedDigest).toBe(`sha256:${hostHex}`);
        expect(mismatch.computedDigest).not.toBe(mismatch.expectedDigest);
        expect(mismatch.message).not.toContain(workDir);
      } finally {
        await gateway.dispose();
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('repairing the artifact restores dispatch without constructing a new executor', async () => {
    const scratch = mkdtempSync(path.join(tmpdir(), 'p24-seat1-repair-'));
    try {
      const workDir = path.join(scratch, 'work');
      const artifactsDir = path.join(workDir, 'artifacts');
      mkdirSync(artifactsDir, { recursive: true });
      const hostBytes = Buffer.from(
        'export default { services: { ping: async () => ({ ok: true }) } };\n',
        'utf8',
      );
      const hostHex = createHash('sha256').update(hostBytes).digest('hex');
      const hostPath = path.join(artifactsDir, hostHex);
      writeFileSync(hostPath, hostBytes);

      const gateway = await createLoaderGateway();
      try {
        const executor = new HostExecutor({
          gateway,
          appId: 'p24-repair',
          environment: 'local',
          kernel: 'aiapp-core@0.1.0',
          workDir,
          hostDigest: `sha256:${hostHex}`,
          hostInterfaceVersion: 1,
        });
        expect(await executor.dispatch('ping', {})).toMatchObject({ ok: true });

        writeFileSync(hostPath, Buffer.from('tampered\n', 'utf8'));
        await expect(executor.dispatch('ping', {})).rejects.toBeInstanceOf(HostArtifactDigestMismatch);

        writeFileSync(hostPath, hostBytes);
        expect(await executor.dispatch('ping', {})).toMatchObject({ ok: true });
      } finally {
        await gateway.dispose();
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('canonical JSON stays the digest basis of the chain (sanity against silent formula drift)', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });
});
