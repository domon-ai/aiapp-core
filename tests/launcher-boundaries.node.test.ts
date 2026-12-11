import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { ContractError } from '../src/contracts/index.js';
import { buildApp, buildPackageExport } from '../src/build/index.js';
import { resolveSharedExternals } from '../src/build/packaging.js';
import { bindEntry, runMigrations } from '../src/control/index.js';
import { readVendorKernelManifest } from '../src/control/kernel-admin.js';
import { parseAdvisory } from '../src/control/release-advisory.js';
import { LaunchError, launchDev, listEntries, portOfOrigin } from '../src/launcher/index.js';
import { CatalogUnavailableError, resolveActiveEntry } from '../src/runtime/catalog.js';
import { mintSyntheticSessionToken, verifySyntheticSessionToken } from '../src/runtime/identity.js';
import { createLoaderGateway } from '../src/runtime/loader/index.js';
import { materializeWorkerdModuleGraph } from '../src/runtime/loader/module-graph.js';
import {
  applyBaselineSecurityHeaders,
  ifNoneMatchSatisfies,
  sendEmpty,
  sendPublicBytes,
  sendText,
} from '../src/runtime/public-response.js';
import {
  InvalidContentLengthError,
  parseContentLengthHeader,
  parseCookieValue,
  readBody,
  RequestBodyTooLargeError,
} from '../src/runtime/server.js';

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

test('verifySyntheticSessionToken rejects malformed, tampered, and invalid-binding payloads', () => {
  const secret = 'wave26-test-secret';
  const token = mintSyntheticSessionToken(
    { id: 'alice', scopes: ['read'], releaseId: 'rel-1', generation: 2 },
    secret,
  );
  assert.deepEqual(verifySyntheticSessionToken(token, secret), {
    id: 'alice',
    scopes: ['read'],
    releaseId: 'rel-1',
    generation: 2,
  });

  assert.equal(verifySyntheticSessionToken('', secret), null);
  assert.equal(verifySyntheticSessionToken('not-a-token', secret), null);
  assert.equal(verifySyntheticSessionToken(`${token}x`, secret), null);
  assert.equal(verifySyntheticSessionToken(token, 'wrong-secret'), null);

  const sign = (rawJson: string): string => {
    const b64 = Buffer.from(rawJson, 'utf8').toString('base64url');
    const sig = createHmac('sha256', secret).update(b64, 'utf8').digest('base64url');
    return `${b64}.${sig}`;
  };
  assert.equal(verifySyntheticSessionToken(sign('not-json'), secret), null);
  assert.equal(verifySyntheticSessionToken(sign('[]'), secret), null);
  assert.equal(verifySyntheticSessionToken(sign('{"id":"","scopes":[]}'), secret), null);
  assert.equal(verifySyntheticSessionToken(sign('{"id":"alice","scopes":[1]}'), secret), null);
  assert.equal(verifySyntheticSessionToken(sign('{"id":"alice","scopes":[],"generation":-1}'), secret), null);
});

test('sendPublicBytes recognizes mixed-case Content-Security-Policy in extra headers', () => {
  const makeMockRes = (): ServerResponse =>
    new ServerResponse(new IncomingMessage(new Socket()));

  const withMixedCase = makeMockRes();
  sendPublicBytes(
    withMixedCase,
    200,
    Buffer.from('<h1>hi</h1>'),
    'text/html; charset=utf-8',
    'rel-1',
    { 'Content-Security-Policy': "frame-ancestors 'self'" },
  );
  assert.equal(withMixedCase.getHeader('content-security-policy'), "frame-ancestors 'self'");

  const withoutCsp = makeMockRes();
  sendPublicBytes(
    withoutCsp,
    200,
    Buffer.from('<h1>hi</h1>'),
    'text/html; charset=utf-8',
    'rel-1',
  );
  assert.equal(
    withoutCsp.getHeader('content-security-policy'),
    "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; script-src 'self'",
  );
});

test('readVendorKernelManifest fails closed on non-object or malformed MANIFEST.json', (t) => {
  const vendorDir = makeTempDir(t, 'vendor-manifest-');
  writeFileSync(path.join(vendorDir, 'MANIFEST.json'), '[]');
  assert.throws(
    () => readVendorKernelManifest(undefined, vendorDir),
    (err: unknown) =>
      err instanceof ContractError && err.message.includes('does not match VendorKernelManifest shape'),
  );

  writeFileSync(path.join(vendorDir, 'MANIFEST.json'), '{"schemaVersion":1,"version":"bad"}');
  assert.throws(
    () => readVendorKernelManifest(undefined, vendorDir),
    (err: unknown) =>
      err instanceof ContractError && err.message.includes('does not match VendorKernelManifest shape'),
  );
});

test('buildApp rejects array pluginDirs and ignores inherited prototype pluginDirs entries', async (t) => {
  const dir = makeTempDir(t, 'build-plugindirs-');
  const appJsonPath = path.join(dir, 'app.json');
  const workDir = path.join(dir, 'work');
  const pluginDir = path.join(dir, 'plugin');
  writeFileSync(
    appJsonPath,
    JSON.stringify({
      schemaVersion: 1,
      id: 'demo',
      environment: 'local',
      domains: ['http://127.0.0.1:19703'],
      name: 'Demo',
      plugins: [{ id: '@acme/p', version: '1.0.0', exports: ['shell'] }],
    }),
  );

  const arrayAsRecord: Record<string, string> = JSON.parse('[]');
  await assert.rejects(
    () =>
      buildApp({
        appJsonPath,
        pluginDirs: arrayAsRecord,
        workDir,
      }),
    (err: unknown) =>
      err instanceof ContractError && err.message.includes('options.pluginDirs must be an object'),
  );

  const inheritedPluginDirs: Record<string, string> = Object.assign(
    Object.create({ '@acme/p': pluginDir }),
    {},
  );
  await assert.rejects(
    () =>
      buildApp({
        appJsonPath,
        pluginDirs: inheritedPluginDirs,
        workDir,
      }),
    (err: unknown) =>
      err instanceof ContractError && err.message.includes('no source directory mapping in pluginDirs'),
  );
});

test('resolveActiveEntry and createLoaderGateway fail closed on corrupt lock_json and invalid storage bindings', async (t) => {
  const { dbPath } = seedCatalog(t);
  bindEntry({ dbPath, origin: 'http://127.0.0.1:19704', appId: 'demo', environment: 'dev' });
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare('UPDATE releases SET lock_json = ? WHERE id = ?').run('not-json', ACTIVE_RELEASE_ID);
  } finally {
    db.close();
  }
  assert.throws(
    () => resolveActiveEntry(dbPath, 'http://127.0.0.1:19704'),
    CatalogUnavailableError,
  );

  await assert.rejects(
    () =>
      createLoaderGateway({
        testAppStorageBindings: [
          { appId: '', environment: 'dev', handler: async () => new Response('ok') },
        ],
      }),
    ContractError,
  );
  await assert.rejects(
    () =>
      createLoaderGateway({
        testAppStorageBindings: [
          { appId: 'demo', environment: 'dev', handler: async () => new Response('ok') },
          { appId: 'demo', environment: 'dev', handler: async () => new Response('ok') },
        ],
      }),
    ContractError,
  );
});

test('sendEmpty and sendText set cache-control no-store on >=400 error responses alongside nosniff', () => {
  const res404 = new ServerResponse(new IncomingMessage(new Socket()));
  applyBaselineSecurityHeaders(res404);
  sendEmpty(res404, 404);
  assert.equal(res404.getHeader('x-content-type-options'), 'nosniff');
  assert.equal(res404.getHeader('cache-control'), 'no-store');

  const res503 = new ServerResponse(new IncomingMessage(new Socket()));
  applyBaselineSecurityHeaders(res503);
  sendText(res503, 503, 'unavailable\n', { 'retry-after': '1' });
  assert.equal(res503.getHeader('x-content-type-options'), 'nosniff');
  assert.equal(res503.getHeader('cache-control'), 'no-store');
  assert.equal(res503.getHeader('retry-after'), '1');
});

test('parseContentLengthHeader and readBody reject malformed/negative content-length and oversized bodies', async () => {
  assert.equal(parseContentLengthHeader(undefined), null);
  assert.equal(parseContentLengthHeader('0'), 0);
  assert.equal(parseContentLengthHeader(' 128 '), 128);

  for (const bad of ['-1', '1.5', '0x10', 'abc', '', ['10', '10']]) {
    assert.throws(() => parseContentLengthHeader(bad), InvalidContentLengthError);
  }

  const reqInvalid = new IncomingMessage(new Socket());
  reqInvalid.headers['content-length'] = '-5';
  await assert.rejects(() => readBody(reqInvalid, 1024), InvalidContentLengthError);

  const reqDeclaredTooLarge = new IncomingMessage(new Socket());
  reqDeclaredTooLarge.headers['content-length'] = '2048';
  await assert.rejects(() => readBody(reqDeclaredTooLarge, 1024), RequestBodyTooLargeError);

  const reqStreamTooLarge = new IncomingMessage(new Socket());
  const streamPromise = readBody(reqStreamTooLarge, 8);
  reqStreamTooLarge.emit('data', Buffer.from('0123456789'));
  await assert.rejects(() => streamPromise, RequestBodyTooLargeError);
});

test('ifNoneMatchSatisfies enforces RFC 9110 weak/multi-tag/wildcard and quote/case bounds', () => {
  const etag = '"abc123"';
  assert.equal(ifNoneMatchSatisfies(null, etag), false);
  assert.equal(ifNoneMatchSatisfies(undefined, etag), false);
  assert.equal(ifNoneMatchSatisfies('', etag), false);
  assert.equal(ifNoneMatchSatisfies('   ,  ', etag), false);
  assert.equal(ifNoneMatchSatisfies('*', ''), false);

  assert.equal(ifNoneMatchSatisfies('*', etag), true);
  assert.equal(ifNoneMatchSatisfies(' "deadbeef" , W/"abc123" ', etag), true);
  assert.equal(ifNoneMatchSatisfies(' "deadbeef" , * ', etag), true);
  assert.equal(ifNoneMatchSatisfies('w/"abc123"', etag), false);
  assert.equal(ifNoneMatchSatisfies('W/ "abc123"', etag), false);
  assert.equal(ifNoneMatchSatisfies('"ABC123"', etag), false);
  assert.equal(ifNoneMatchSatisfies('abc123', etag), false);
  assert.equal(ifNoneMatchSatisfies('"*"', etag), false);
  assert.equal(ifNoneMatchSatisfies('"a,b"', '"a,b"'), true);
  assert.equal(ifNoneMatchSatisfies('"deadbeef", W/"a,b"', '"a,b"'), true);
  assert.equal(ifNoneMatchSatisfies('"a,b', '"a,b'), false);
});

test('parseCookieValue preserves = values and rejects duplicates, control chars, and malformed encodings', () => {
  assert.equal(
    parseCookieValue(' other=1 ; aiapp_session = abc== ; trailing=2 ', 'aiapp_session'),
    'abc==',
  );
  assert.equal(parseCookieValue(null, 'aiapp_session'), null);
  assert.equal(parseCookieValue('aiapp_session=a', ''), null);
  assert.equal(parseCookieValue('aiapp_session=   ', 'aiapp_session'), null);
  assert.equal(parseCookieValue('aiapp_session=first; aiapp_session=second', 'aiapp_session'), null);
  assert.equal(parseCookieValue('aiapp_session=a\nb', 'aiapp_session'), null);
  assert.equal(parseCookieValue('aiapp_session=a%00b', 'aiapp_session'), null);
  assert.equal(parseCookieValue('aiapp_session=a%7Fb', 'aiapp_session'), null);
  assert.equal(parseCookieValue('aiapp_session=%E0%A4%A', 'aiapp_session'), null);
});
