import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { ContractError } from '../src/contracts/index.js';
import { buildPackageExport } from '../src/build/index.js';
import { resolveSharedExternals } from '../src/build/packaging.js';
import { bindEntry, runMigrations } from '../src/control/index.js';
import { parseAdvisory } from '../src/control/release-advisory.js';
import { LaunchError, launchDev, listEntries, portOfOrigin } from '../src/launcher/index.js';
import { materializeWorkerdModuleGraph } from '../src/runtime/loader/module-graph.js';

const ACTIVE_RELEASE_ID = `sha256:${'a'.repeat(64)}`;

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedCatalog(t: TestContext): { dbPath: string; workDir: string } {
  const dir = makeTempDir(t, 'launcher-boundaries-');
  const dbPath = path.join(dir, 'catalog.sqlite');
  const workDir = path.join(dir, 'work');
  runMigrations(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("INSERT INTO apps(id, name, created_at) VALUES ('demo', 'Demo', '2026-01-01T00:00:00.000Z')").run();
    db.prepare(
      'INSERT INTO app_environments(app_id, environment, active_release_id, release_generation) VALUES (?, ?, ?, 0)',
    ).run('demo', 'dev', ACTIVE_RELEASE_ID);
    db.prepare(
      'INSERT INTO releases(id, app_id, environment, kernel_version, lock_digest, lock_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(ACTIVE_RELEASE_ID, 'demo', 'dev', 'test-kernel', `sha256:${'b'.repeat(64)}`, '{}', '2026-01-01T00:00:00.000Z');
  } finally {
    db.close();
  }
  return { dbPath, workDir };
}

test('portOfOrigin accepts valid loopback origins and rejects invalid forms', () => {
  assert.equal(portOfOrigin('http://127.0.0.1:19700'), 19700);
  assert.equal(portOfOrigin('http://127.0.0.1:1'), 1);
  assert.equal(portOfOrigin('http://127.0.0.1:65535'), 65535);

  for (const invalid of [
    '',
    'http://127.0.0.1:0',
    'http://127.0.0.1:65536',
    'https://127.0.0.1:19700',
    'http://localhost:19700',
    'http://127.0.0.1:19700/',
    'http://127.0.0.1:19700/app',
  ]) {
    assert.equal(portOfOrigin(invalid), null, `expected null for ${invalid}`);
  }
});

test('listEntries fails closed on empty path, missing db, or missing entries table', (t) => {
  assert.throws(() => listEntries(''), LaunchError);
  assert.throws(() => listEntries('   '), LaunchError);

  const dir = makeTempDir(t, 'launcher-empty-db-');
  assert.throws(() => listEntries(path.join(dir, 'missing.sqlite')), LaunchError);

  const emptyDb = path.join(dir, 'empty.sqlite');
  const db = new DatabaseSync(emptyDb);
  db.exec('CREATE TABLE other (id INTEGER PRIMARY KEY)');
  db.close();
  assert.throws(() => listEntries(emptyDb), LaunchError);
});

test('launchDev validates dbPath, workDir, and explicit ports before starting servers', async (t) => {
  const { dbPath, workDir } = seedCatalog(t);
  bindEntry({ dbPath, origin: 'http://127.0.0.1:19701', appId: 'demo', environment: 'dev' });

  await assert.rejects(
    () => launchDev({ dbPath: '', workDir }),
    (err: unknown) => err instanceof LaunchError && err.message.includes('dbPath'),
  );
  await assert.rejects(
    () => launchDev({ dbPath, workDir: '   ' }),
    (err: unknown) => err instanceof LaunchError && err.message.includes('workDir'),
  );

  for (const badPorts of [[0], [65536], [19701.5], [Number.NaN], [19701, 19701]]) {
    await assert.rejects(
      () => launchDev({ dbPath, workDir, ports: badPorts }),
      LaunchError,
      `expected LaunchError for ports=${JSON.stringify(badPorts)}`,
    );
  }

  await assert.rejects(
    () => launchDev({ dbPath, workDir, ports: [19702] }),
    (err: unknown) => err instanceof LaunchError && err.message.includes('do not correspond one-to-one'),
  );
  await assert.rejects(
    () => launchDev({ dbPath, workDir, ports: [] }),
    (err: unknown) => err instanceof LaunchError && err.message.includes('was not requested'),
  );
});

test('resolveSharedExternals validates hostProvidedExternals semver and uses own properties only', () => {
  assert.throws(
    () =>
      resolveSharedExternals({
        manifestExternals: ['react'],
        hostProvidedExternals: { react: 'not-semver' },
        where: 'test',
      }),
    ContractError,
  );

  const hostProvided: Record<string, string> = {};
  assert.throws(
    () =>
      resolveSharedExternals({
        manifestExternals: ['toString'],
        hostProvidedExternals: hostProvided,
        where: 'test',
      }),
    ContractError,
  );

  const resolved = resolveSharedExternals({
    buildExternals: [{ specifier: 'react', provider: 'host', version: '19.0.0' }],
    hostProvidedExternals: { react: '19.0.0' },
    where: 'test',
  });
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0]?.specifier, 'react');

  const protoWildcardHost: Record<string, string> = Object.assign(
    Object.create({ 'react-*': '19.0.0' }),
    {},
  );
  assert.throws(
    () =>
      resolveSharedExternals({
        manifestExternals: ['react-*'],
        hostProvidedExternals: protoWildcardHost,
        where: 'test',
      }),
    ContractError,
  );
});

test('buildPackageExport rejects prototype-chain export names with ContractError', async (t) => {
  const pluginDir = makeTempDir(t, 'build-ownprop-');
  writeFileSync(
    path.join(pluginDir, 'plugin.json'),
    JSON.stringify({
      schemaVersion: 1,
      id: '@acme/proto-guard',
      version: '1.0.0',
      exports: {
        main: { kind: 'library', entry: './index.js' },
      },
    }),
  );
  writeFileSync(path.join(pluginDir, 'index.js'), 'export const ok = true;\n');

  await assert.rejects(
    () =>
      buildPackageExport({
        pluginDir,
        exportName: 'toString',
      }),
    (err: unknown) =>
      err instanceof ContractError && err.message.includes('is not declared in plugin.json'),
  );
});

test('materializeWorkerdModuleGraph and parseAdvisory ignore inherited prototype properties', () => {
  const inheritedRoles: Record<string, 'plugin-host' | 'wrapper'> = Object.assign(
    Object.create({ 'dep.js': 'wrapper' }),
    {},
  );
  const graph = materializeWorkerdModuleGraph({
    hostSource: 'export default { fetch() { return new Response("ok"); } };',
    preBuiltModules: { 'dep.js': 'export const x = 1;' },
    moduleRoles: inheritedRoles,
  });
  assert.equal(graph.moduleRoles['dep.js'], 'plugin-dep');

  const inheritedAdvisory: Record<string, unknown> = Object.assign(
    Object.create({
      releaseId: 'sha256:' + 'a'.repeat(64),
      reason: 'inherited',
      impact: 'low',
    }),
    {},
  );
  assert.throws(() => parseAdvisory(inheritedAdvisory), ContractError);
});
