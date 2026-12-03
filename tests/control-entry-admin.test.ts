/**
 * entry-admin boundary contract: bind/revoke/list keep the phase 2 semantics,
 * and every input (origin, appId, environment) passes strict fail-closed
 * validation with actionable ContractError messages before the database is
 * touched. Catalog fixtures are seeded through runMigrations plus direct
 * app_environments/releases inserts; entries rows themselves are only ever
 * written through the public bindEntry/revokeEntry/listEntries interfaces.
 */
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { ContractError } from '../src/contracts/index.js';
import { bindEntry, listEntries, revokeEntry, runMigrations } from '../src/control/index.js';

const ACTIVE_RELEASE_ID = `sha256:${'a'.repeat(64)}`;
const ORIGIN_A = 'http://127.0.0.1:19610';
const ORIGIN_B = 'http://127.0.0.1:19611';

function makeCatalog(t: TestContext, opts: { activeReleaseId?: string | null } = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'entry-admin-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'catalog.sqlite');
  runMigrations(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("INSERT INTO apps(id, name, created_at) VALUES ('hello', 'Hello', '2026-01-01T00:00:00.000Z')").run();
    db.prepare(
      'INSERT INTO app_environments(app_id, environment, active_release_id, release_generation) VALUES (?, ?, ?, 0)',
    ).run('hello', 'local', opts.activeReleaseId === undefined ? ACTIVE_RELEASE_ID : opts.activeReleaseId);
    db.prepare(
      'INSERT INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(ACTIVE_RELEASE_ID, 'hello', 'local', 'test-kernel', `sha256:${'b'.repeat(64)}`, '{}', '2026-01-01T00:00:00.000Z');
  } finally {
    db.close();
  }
  return dbPath;
}

function assertContractError(fn: () => unknown, messagePattern: RegExp): void {
  let thrown: unknown;
  try {
    fn();
  } catch (caught) {
    thrown = caught;
  }
  assert.ok(thrown instanceof ContractError, `expected ContractError, got ${String(thrown)}`);
  assert.match(thrown.message, messagePattern);
}

test('bind, idempotent rebind, alias canonical order, revoke, and replay follow the phase 2 contract', (t) => {
  const dbPath = makeCatalog(t);

  const first = bindEntry({ dbPath, origin: ORIGIN_A, appId: 'hello', environment: 'local' });
  assert.deepEqual(first, { created: true, canonical: true, bindingGeneration: 0 });

  const rebind = bindEntry({ dbPath, origin: ORIGIN_A, appId: 'hello', environment: 'local' });
  assert.deepEqual(rebind, { created: false, canonical: true, bindingGeneration: 0 });

  const alias = bindEntry({ dbPath, origin: ORIGIN_B, appId: 'hello', environment: 'local' });
  assert.deepEqual(alias, { created: true, canonical: false, bindingGeneration: 0 });

  let rows = listEntries(dbPath);
  assert.deepEqual(
    rows.map((row) => [row.origin, row.revoked, row.bindingGeneration, row.isCanonical]),
    [
      [ORIGIN_A, 0, 0, 1],
      [ORIGIN_B, 0, 0, 0],
    ],
  );

  const revoked = revokeEntry({ dbPath, origin: ORIGIN_A });
  assert.deepEqual(revoked, { revoked: true, bindingGeneration: 1 });

  const replay = revokeEntry({ dbPath, origin: ORIGIN_A });
  assert.deepEqual(replay, { revoked: false, bindingGeneration: 1 });

  rows = listEntries(dbPath);
  assert.equal(rows[0]?.revoked, 1);
  assert.equal(rows[0]?.bindingGeneration, 1);
  assert.equal(rows[0]?.isCanonical, 1);
  assert.equal(rows[1]?.revoked, 0);

  assertContractError(
    () => bindEntry({ dbPath, origin: ORIGIN_A, appId: 'hello', environment: 'local' }),
    /is revoked .* no revival/s,
  );
});

test('missing catalog database, unknown tuples, and inactive releases fail closed', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'entry-admin-test-missing-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missingDbPath = path.join(dir, 'absent.sqlite');

  assertContractError(
    () => bindEntry({ dbPath: missingDbPath, origin: ORIGIN_A, appId: 'hello', environment: 'local' }),
    /bindEntry: catalog database does not exist/,
  );

  const dbPath = makeCatalog(t);
  assertContractError(
    () => bindEntry({ dbPath, origin: ORIGIN_A, appId: 'no-such-app', environment: 'local' }),
    /has no "local" environment in the catalog/,
  );
  assertContractError(
    () => bindEntry({ dbPath, origin: ORIGIN_A, appId: 'hello', environment: 'staging' }),
    /has no "staging" environment in the catalog/,
  );

  const inactiveDbPath = makeCatalog(t, { activeReleaseId: null });
  assertContractError(
    () => bindEntry({ dbPath: inactiveDbPath, origin: ORIGIN_A, appId: 'hello', environment: 'local' }),
    /has no active release/,
  );

  assertContractError(() => revokeEntry({ dbPath, origin: 'http://127.0.0.1:19619' }), /no catalog entry for origin/);
});

test('invalid origins are rejected before the catalog database is even opened', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'entry-admin-test-origin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const absentDbPath = path.join(dir, 'never-created.sqlite');

  const badOrigins: Array<[string, RegExp]> = [
    ['', /must be a non-empty http\(s\) origin/],
    ['not-a-url', /not a valid URL/],
    ['ftp://127.0.0.1:19610', /scheme must be http or https/],
    ['http://user:pass@127.0.0.1:19610', /credentials in the URL are not allowed/],
    ['http://user@127.0.0.1:19610', /credentials in the URL are not allowed/],
    ['http://127.0.0.1:19610/path', /bare origin without path, query, or fragment/],
    ['http://127.0.0.1:19610/', /bare origin without path, query, or fragment/],
    ['http://127.0.0.1:19610?q=1', /bare origin without path, query, or fragment/],
    ['http://127.0.0.1:19610#frag', /bare origin without path, query, or fragment/],
    ['http://127.0.0.1:0', /port must be an integer between 1 and 65535/],
    ['http://127.0.0.1:99999', /not a valid URL/],
    [' http://127.0.0.1:19610', /leading or trailing whitespace/],
    [`http://127.0.0.1:19610/${'x'.repeat(2100)}`, /origin exceeds the 2048 character limit/],
  ];
  for (const [origin, pattern] of badOrigins) {
    assertContractError(
      () => bindEntry({ dbPath: absentDbPath, origin, appId: 'hello', environment: 'local' }),
      pattern,
    );
    assertContractError(() => revokeEntry({ dbPath: absentDbPath, origin }), pattern);
  }

  assertContractError(
    () => bindEntry({ dbPath: absentDbPath, origin: 'not-a-url', appId: 'hello', environment: 'local' }),
    /^bindEntry: invalid origin "not-a-url": not a valid URL/,
  );
  assertContractError(
    () => revokeEntry({ dbPath: absentDbPath, origin: 'not-a-url' }),
    /^revokeEntry: invalid origin "not-a-url": not a valid URL/,
  );
});

test('invalid app ids and environments are rejected with actionable messages', (t) => {
  const dbPath = makeCatalog(t);

  const badAppIds: Array<[string, RegExp]> = [
    ['', /must be a non-empty app id/],
    ['Hello', /expected an app id matching/],
    ['1hello', /expected an app id matching/],
    ['hello_world', /expected an app id matching/],
    ['hello/app', /expected an app id matching/],
    ['../escape', /expected an app id matching/],
    ['hello\nworld', /expected an app id matching/],
    ['x'.repeat(129), /app id exceeds the 128 character limit/],
  ];
  for (const [appId, pattern] of badAppIds) {
    assertContractError(
      () => bindEntry({ dbPath, origin: ORIGIN_A, appId, environment: 'local' }),
      pattern,
    );
  }

  const badEnvironments: Array<[string, RegExp]> = [
    ['', /must be a non-empty environment/],
    ['lo cal', /must not contain whitespace/],
    ['lo\tcal', /must not contain control characters/],
    ['lo\ncal', /must not contain control characters/],
    ['lo/cal', /path separators or traversal segments/],
    ['lo\\cal', /path separators or traversal segments/],
    ['..', /path separators or traversal segments/],
    ['a..b', /path separators or traversal segments/],
    [' env', /leading or trailing whitespace/],
    ['x'.repeat(65), /environment exceeds the 64 character limit/],
  ];
  for (const [environment, pattern] of badEnvironments) {
    assertContractError(
      () => bindEntry({ dbPath, origin: ORIGIN_A, appId: 'hello', environment }),
      pattern,
    );
  }

  assertContractError(
    () => bindEntry({ dbPath, origin: ORIGIN_A, appId: 'hello', environment: '../escape' }),
    /^bindEntry: invalid environment "..\/escape": /,
  );

  const staged = bindEntry({ dbPath, origin: ORIGIN_A, appId: 'hello', environment: 'local' });
  assert.equal(staged.created, true);
  assert.equal(listEntries(dbPath).length, 1);
});
