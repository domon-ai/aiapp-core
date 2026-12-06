// P23 Seat 1 — Face C: static audit surface over an assembled release tree.
// Every artifact record resolves to a byte-exact content-addressed file, every
// file in the artifact tree is declared, served HTML references resolve inside
// the tree with matching SRI, and the report is byte-identical for identical
// input trees (no machine-local paths, canonical digest over the violations).
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import {
  assertAssembledReleaseAudit,
  auditAssembledRelease,
} from '../../src/build/release-audit.js';
import { ContractError } from '../../src/contracts/errors.js';
import type { AssembledReleaseAuditViolation } from '../../src/build/release-audit.js';

interface ReleaseFixtureOptions {
  readonly indexHtmlBytes?: Buffer;
  readonly clientBytes?: Buffer;
  readonly extraFiles?: readonly string[];
  readonly omitArtifacts?: readonly ('client' | 'index')[];
  readonly mutateClientAfterLock?: (clientBytes: Buffer) => Buffer;
}

interface ReleaseFixture {
  readonly workDir: string;
  readonly clientBytes: Buffer;
  readonly indexHtmlBytes: Buffer;
  cleanup(): void;
}

function sriFor(bytes: Buffer): string {
  return `sha256-${createHash('sha256').update(bytes).digest('base64')}`;
}

function rewriteIndexHtml(fixture: ReleaseFixture, html: string): void {
  const oldIndexHex = createHash('sha256').update(fixture.indexHtmlBytes).digest('hex');
  const newIndexBytes = Buffer.from(html, 'utf8');
  const newIndexHex = createHash('sha256').update(newIndexBytes).digest('hex');
  const artifactsDir = path.join(fixture.workDir, 'artifacts');
  writeFileSync(path.join(artifactsDir, newIndexHex), newIndexBytes);
  rmSync(path.join(artifactsDir, oldIndexHex));
  const lockPath = path.join(fixture.workDir, 'lock.json');
  const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as {
    artifacts: { role: string; digest: string; mediaType: string; byteSize: number }[];
  };
  lock.artifacts = lock.artifacts.map((record) =>
    record.role === 'index-html'
      ? { ...record, digest: `sha256:${newIndexHex}`, byteSize: newIndexBytes.byteLength }
      : record,
  );
  writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
}

function writeReleaseFixture(options: ReleaseFixtureOptions = {}): ReleaseFixture {
  const workDir = mkdtempSync(path.join(tmpdir(), 'p23-seat1-release-audit-'));
  const clientBytes = options.clientBytes ?? Buffer.from('export const client = "c";\n', 'utf8');
  const clientHex = createHash('sha256').update(clientBytes).digest('hex');
  const baseHtml =
    options.indexHtmlBytes === undefined
      ? `<!doctype html><html><head></head><body><script type="module" src="/assets/${clientHex}.js" integrity="${sriFor(clientBytes)}"></script></body></html>`
      : options.indexHtmlBytes.toString('utf8');
  const indexHtmlBytes = Buffer.from(baseHtml, 'utf8');
  const indexHex = createHash('sha256').update(indexHtmlBytes).digest('hex');

  const artifacts: { role: string; digest: string; mediaType: string; byteSize: number }[] = [
    { role: 'client-script', digest: `sha256:${clientHex}`, mediaType: 'text/javascript', byteSize: clientBytes.byteLength },
    { role: 'index-html', digest: `sha256:${indexHex}`, mediaType: 'text/html', byteSize: indexHtmlBytes.byteLength },
  ];
  const omitted = new Set(options.omitArtifacts ?? []);

  const lock = {
    schemaVersion: 1,
    kernel: { name: 'aiapp-core', version: '0.1.0' },
    app: { id: 'audit-app', environment: 'local', domains: ['http://127.0.0.1:8787'] },
    plugins: [],
    hostInterfaceVersion: null,
    artifacts,
  };

  const artifactsDir = path.join(workDir, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });
  if (!omitted.has('client')) {
    writeFileSync(path.join(artifactsDir, clientHex), options.mutateClientAfterLock ? options.mutateClientAfterLock(clientBytes) : clientBytes);
  }
  if (!omitted.has('index')) {
    writeFileSync(path.join(artifactsDir, indexHex), indexHtmlBytes);
  }
  for (const extra of options.extraFiles ?? []) {
    writeFileSync(path.join(artifactsDir, extra), 'stray\n', 'utf8');
  }
  writeFileSync(path.join(workDir, 'lock.json'), `${JSON.stringify(lock, null, 2)}\n`, 'utf8');

  return {
    workDir,
    clientBytes,
    indexHtmlBytes,
    cleanup() {
      rmSync(workDir, { recursive: true, force: true });
    },
  };
}

test.describe('P23-C: assembled-release static audit', () => {
  test('a clean release audits clean and the report is byte-identical across identical trees at different paths', () => {
    const a = writeReleaseFixture();
    const b = writeReleaseFixture();
    try {
      const reportA = auditAssembledRelease({ workDir: a.workDir });
      const reportB = auditAssembledRelease({ workDir: b.workDir });
      expect(reportA.violations).toEqual([]);
      const jsonA = JSON.stringify(reportA);
      const jsonB = JSON.stringify(reportB);
      expect(jsonB).toBe(jsonA);
      expect(reportA.digest).toBe(reportB.digest);
      expect(jsonA).not.toContain(tmpdir());
    } finally {
      a.cleanup();
      b.cleanup();
    }
  });

  test('undeclared files and unaddressable entries in the artifact tree are reported', () => {
    const fixture = writeReleaseFixture({
      extraFiles: ['stray-note.txt', 'not-a-digest.js'],
    });
    try {
      mkdirSync(path.join(fixture.workDir, 'artifacts', 'nested'), { recursive: true });
      const report = auditAssembledRelease({ workDir: fixture.workDir });
      const kinds = report.violations.map((violation) => violation.kind);
      expect(kinds).toContain('undeclared_file');
      expect(kinds).toContain('unaddressable_entry');
      const stray = report.violations.find(
        (violation) => violation.kind === 'undeclared_file' && violation.path === 'artifacts/stray-note.txt',
      );
      expect(stray).toBeDefined();
      const nested = report.violations.find((violation) => violation.path === 'artifacts/nested');
      expect(nested?.kind).toBe('unaddressable_entry');
    } finally {
      fixture.cleanup();
    }
  });

  test('tampered artifact bytes and missing artifacts are reported against their lock roles', () => {
    const tampered = writeReleaseFixture({
      mutateClientAfterLock: (clientBytes) => Buffer.concat([clientBytes, Buffer.from('// tampered\n', 'utf8')]),
    });
    try {
      const report = auditAssembledRelease({ workDir: tampered.workDir });
      const mismatch = report.violations.find((violation) => violation.kind === 'digest_mismatch');
      expect(mismatch).toBeDefined();
      expect(mismatch?.role).toBe('client-script');
    } finally {
      tampered.cleanup();
    }

    const missing = writeReleaseFixture({ omitArtifacts: ['client'] });
    try {
      const report = auditAssembledRelease({ workDir: missing.workDir });
      const absent = report.violations.find((violation) => violation.kind === 'missing_artifact');
      expect(absent).toBeDefined();
      expect(absent?.role).toBe('client-script');
    } finally {
      missing.cleanup();
    }
  });

  test('served HTML references must resolve inside the artifact tree with matching SRI', () => {
    const unresolved = writeReleaseFixture();
    try {
      rewriteIndexHtml(
        unresolved,
        `<!doctype html><html><head></head><body><script type="module" src="/assets/${'e'.repeat(64)}.js" integrity="${sriFor(unresolved.clientBytes)}"></script></body></html>`,
      );
      const report = auditAssembledRelease({ workDir: unresolved.workDir });
      const reference = report.violations.find((violation) => violation.kind === 'unresolved_reference');
      expect(reference).toBeDefined();
      expect(reference?.role).toBe('index-html');
    } finally {
      unresolved.cleanup();
    }

    const mismatched = writeReleaseFixture();
    try {
      const clientHex = createHash('sha256').update(mismatched.clientBytes).digest('hex');
      rewriteIndexHtml(
        mismatched,
        `<!doctype html><html><head></head><body><script type="module" src="/assets/${clientHex}.js" integrity="sha256-${'A'.repeat(43)}B"></script></body></html>`,
      );
      const report = auditAssembledRelease({ workDir: mismatched.workDir });
      const integrity = report.violations.find((violation) => violation.kind === 'reference_integrity_mismatch');
      expect(integrity).toBeDefined();
    } finally {
      mismatched.cleanup();
    }

    const noIntegrity = writeReleaseFixture();
    try {
      const clientHex = createHash('sha256').update(noIntegrity.clientBytes).digest('hex');
      rewriteIndexHtml(
        noIntegrity,
        `<!doctype html><html><head></head><body><script type="module" src="/assets/${clientHex}.js"></script></body></html>`,
      );
      const report = auditAssembledRelease({ workDir: noIntegrity.workDir });
      const missingIntegrity = report.violations.find((violation) => violation.kind === 'reference_missing_integrity');
      expect(missingIntegrity).toBeDefined();
    } finally {
      noIntegrity.cleanup();
    }
  });

  test('assertAssembledReleaseAudit passes a clean tree and fails closed listing every violation', () => {
    const clean = writeReleaseFixture();
    try {
      const report = assertAssembledReleaseAudit({ workDir: clean.workDir });
      expect(report.violations).toEqual([]);
    } finally {
      clean.cleanup();
    }

    const dirty = writeReleaseFixture({
      extraFiles: ['stray.bin'],
      mutateClientAfterLock: (clientBytes) => Buffer.from('totally different bytes\n', 'utf8'),
    });
    try {
      expect(() => assertAssembledReleaseAudit({ workDir: dirty.workDir })).toThrow(ContractError);
      try {
        assertAssembledReleaseAudit({ workDir: dirty.workDir });
        throw new Error('expected the audit gate to refuse the dirty tree');
      } catch (err) {
        expect(err).toBeInstanceOf(ContractError);
        const message = (err as Error).message;
        expect(message).toContain('undeclared_file');
        expect(message).toContain('digest_mismatch');
      }
    } finally {
      dirty.cleanup();
    }
  });

  test('a missing or malformed lock.json fails closed instead of auditing an unanchored tree', () => {
    const fixture = writeReleaseFixture();
    try {
      rmSync(path.join(fixture.workDir, 'lock.json'));
      expect(() => auditAssembledRelease({ workDir: fixture.workDir })).toThrow(ContractError);
      writeFileSync(path.join(fixture.workDir, 'lock.json'), '{"schemaVersion":2}\n', 'utf8');
      expect(() => auditAssembledRelease({ workDir: fixture.workDir })).toThrow(/compatibility matrix/);
    } finally {
      fixture.cleanup();
    }
  });

  test('violation ordering is deterministic and typed', () => {
    const fixture = writeReleaseFixture({
      extraFiles: ['b-stray.bin', 'a-stray.bin'],
      mutateClientAfterLock: (clientBytes) => Buffer.from('rewritten\n', 'utf8'),
    });
    try {
      const report = auditAssembledRelease({ workDir: fixture.workDir });
      const paths = report.violations.map((violation) => violation.path);
      expect([...paths].sort()).toEqual(paths);
      const typed: readonly AssembledReleaseAuditViolation[] = report.violations;
      expect(typed.length).toBeGreaterThan(0);
    } finally {
      fixture.cleanup();
    }
  });
});
