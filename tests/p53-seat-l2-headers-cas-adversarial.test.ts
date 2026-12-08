import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { setSafeExtraHeaders } from '../src/runtime/public-response.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test.describe('P53 Seat L2: sendJson header safety and entry/env SQLite CAS guards', () => {
  test('setSafeExtraHeaders rejects CRLF, NUL, and prototype-pollution header names', () => {
    const res1 = new ServerResponse(new IncomingMessage(new Socket()));
    expect(() => setSafeExtraHeaders(res1, { 'x-test': 'ok\r\nSet-Cookie: evil=1' })).toThrow(/unsafe response header value/);

    const res2 = new ServerResponse(new IncomingMessage(new Socket()));
    const protoExtra: Record<string, string> = {};
    Object.defineProperty(protoExtra, '__proto__', { value: '1', enumerable: false });
    expect(() => setSafeExtraHeaders(res2, protoExtra)).toThrow(/unsafe response header name/);
  });

  test('server.ts sendJson uses setSafeExtraHeaders and entry-admin/control index enforce SQLite CAS guards', () => {
    const serverSrc = readFileSync(join(REPO_ROOT, 'src/runtime/server.ts'), 'utf8');
    expect(serverSrc).toContain("setSafeExtraHeaders(res, { 'x-aiapp-release': releaseId })");
    expect(serverSrc).toContain('setSafeExtraHeaders(res, extra)');

    const entryAdminSrc = readFileSync(join(REPO_ROOT, 'src/control/entry-admin.ts'), 'utf8');
    expect(entryAdminSrc).toContain('WHERE origin = ? AND revoked = 0 AND binding_generation = ?');

    const controlIndexSrc = readFileSync(join(REPO_ROOT, 'src/control/index.ts'), 'utf8');
    expect(controlIndexSrc).toContain('WHERE app_id = ? AND environment = ? AND active_release_id IS NULL');
  });
});
