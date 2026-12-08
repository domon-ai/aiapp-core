import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { portOfOrigin } from '../src/launcher/index.js';
import { resolveActiveEntry } from '../src/runtime/catalog.js';
import { parseFrameEmbeddingPolicy } from '../src/runtime/frame-policy.js';
import { parseHostInterfaceClaim } from '../src/runtime/host-interface-gate.js';

test.describe('P52 Seat3: bare origin, decimal port, and runtime boundary adversarial', () => {
  test('portOfOrigin rejects leading-zero, default-port, hex, and scientific-notation ports', () => {
    expect(portOfOrigin('http://127.0.0.1:8080')).toBe(8080);
    expect(portOfOrigin('http://127.0.0.1:65535')).toBe(65535);

    const invalidOrigins = [
      'http://127.0.0.1:0',
      'http://127.0.0.1:80',
      'http://127.0.0.1:08080',
      'http://127.0.0.1:0x1f90',
      'http://127.0.0.1:1e3',
      'http://127.0.0.1:8080/',
      'http://127.0.0.1:8080?x=1',
      'http://user@127.0.0.1:8080',
    ];
    for (const invalid of invalidOrigins) {
      expect(portOfOrigin(invalid)).toBeNull();
    }
  });

  test('resolveActiveEntry fails closed with not-found on non-bare origins without opening db', () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'aiapp-p52-origin-'));
    try {
      const missingDb = path.join(tmp, 'nonexistent.sqlite');
      for (const nonBare of [
        '',
        'https://example.com/',
        'https://example.com:443',
        'http://127.0.0.1:80',
        'http://127.0.0.1:08080',
        'http://user:pass@127.0.0.1:8080',
        'http://127.0.0.1:8080/path',
        'ftp://127.0.0.1:8080',
      ]) {
        expect(resolveActiveEntry(missingDb, nonBare)).toEqual({ status: 'not-found' });
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('frame-policy and host-interface-gate reject non-bare origins and non-decimal versions', () => {
    for (const badOrigin of [
      'https://example.com:443',
      'https://example.com/',
      'https://*.example.com',
      'http://127.0.0.1:08080',
      'https://user@example.com',
    ]) {
      expect(() =>
        parseFrameEmbeddingPolicy({
          kind: 'allowlist',
          allowedOrigins: [badOrigin],
          allowedPaths: ['/'],
        }),
      ).toThrow(/frameEmbeddingPolicy/);
    }

    expect(parseHostInterfaceClaim('0x10')).toEqual({ kind: 'unreadable' });
    expect(parseHostInterfaceClaim('1e2')).toEqual({ kind: 'unreadable' });
    expect(parseHostInterfaceClaim('0')).toEqual({ kind: 'unreadable' });
    expect(parseHostInterfaceClaim('2')).toEqual({ kind: 'version', version: 2 });
  });
});
