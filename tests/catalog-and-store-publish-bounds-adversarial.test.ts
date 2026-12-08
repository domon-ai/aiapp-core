import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';

import { validateServerConfig } from '../src/control/store-publish/server.js';
import { CatalogUnavailableError, resolveActiveEntry } from '../src/runtime/catalog.js';

const VALID_DIGEST = `sha256:${'a'.repeat(64)}`;

test('validateServerConfig rejects non-enumerable unknown properties on root and candidates', () => {
  const rootWithHidden: Record<string, unknown> = {
    appId: 'demo-app',
    environment: 'staging',
    allowedOrigins: ['https://demo.example'],
    workRoot: './work',
    candidates: [],
  };
  Object.defineProperty(rootWithHidden, 'hiddenEvil', { enumerable: false, value: true });
  expect(() => validateServerConfig(rootWithHidden)).toThrow(/unknown property "hiddenEvil"/);

  const candidateWithHidden: Record<string, unknown> = { releaseId: VALID_DIGEST };
  Object.defineProperty(candidateWithHidden, 'hiddenCand', { enumerable: false, value: 1 });
  expect(() =>
    validateServerConfig({
      appId: 'demo-app',
      environment: 'staging',
      allowedOrigins: ['https://demo.example'],
      workRoot: './work',
      candidates: [candidateWithHidden],
    }),
  ).toThrow(/unknown property "hiddenCand"/);
});

test('resolveActiveEntry rejects unsafe integer revoked column via Number.isSafeInteger', () => {
  const dir = mkdtempSync(join(tmpdir(), 'core-catalog-int-'));
  const dbPath = join(dir, 'catalog.sqlite');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE origins (origin TEXT PRIMARY KEY, app_id TEXT NOT NULL, environment TEXT NOT NULL);
      CREATE TABLE entries (app_id TEXT NOT NULL, environment TEXT NOT NULL, revoked INTEGER NOT NULL, active_release_id TEXT, PRIMARY KEY (app_id, environment));
      CREATE TABLE releases (release_id TEXT PRIMARY KEY, app_id TEXT NOT NULL, environment TEXT NOT NULL, lock_json TEXT NOT NULL);
    `);
    db.prepare('INSERT INTO origins (origin, app_id, environment) VALUES (?, ?, ?)').run(
      'https://demo.example',
      'demo-app',
      'staging',
    );
    db.prepare('INSERT INTO entries (app_id, environment, revoked, active_release_id) VALUES (?, ?, ?, ?)').run(
      'demo-app',
      'staging',
      9007199254740993n,
      null,
    );
    db.close();

    expect(() => resolveActiveEntry(dbPath, 'https://demo.example')).toThrow(CatalogUnavailableError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
