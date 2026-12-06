// P20 Seat 1 — Face B: assembled-artifact SRI and CSP surface consistency.
// - The kernel-injected client module script carries `integrity="sha256-<b64>"`
//   derived from the exact artifact bytes, and `verifyAssembledHtmlIntegrity`
//   refuses any HTML whose declared integrity diverges from the referenced
//   artifact bytes (tamper => refuse), any integrity-less external
//   script/stylesheet reference, and any reference that resolves to no
//   artifact. The exempt surface (inline JSON data blocks, inline <style>,
//   data: URLs, navigation links) is pinned as a named constant.
// - `assertHtmlWithinCspSurface` refuses artifacts whose resource face exceeds
//   what the served CSP governs (script-src 'self'): external scripts,
//   executable inline scripts, and external stylesheets all fail closed.
// Build-only: no ports, no kernel, no database.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { buildApp } from '../../src/build/index.js';
import {
  assertHtmlWithinCspSurface,
  integrityForBytes,
  SRI_EXEMPT_SURFACES,
  verifyAssembledHtmlIntegrity,
} from '../../src/build/html-integrity.js';
import { ContractError } from '../../src/contracts/errors.js';
import { helloPluginDir } from '../helpers/modules.js';

interface LockArtifact {
  role: string;
  digest: string;
  mediaType: string;
}

function artifactBytes(workDir: string, role: string): { bytes: Buffer; digest: string } {
  const lock = JSON.parse(readFileSync(join(workDir, 'lock.json'), 'utf8')) as {
    artifacts: LockArtifact[];
  };
  const found = lock.artifacts.find((artifact) => artifact.role === role);
  if (found === undefined) throw new Error(`fixture must carry a ${role} artifact`);
  return {
    bytes: readFileSync(join(workDir, 'artifacts', found.digest.slice('sha256:'.length))),
    digest: found.digest,
  };
}

let workDir: string;
let indexHtml: string;
let clientBytes: Buffer;

test.beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), 'aiapp-p20b-'));
  workDir = join(root, 'work');
  mkdirSync(workDir, { recursive: true });
  const appJsonPath = join(root, 'app.json');
  const appJson = {
    schemaVersion: 1,
    id: 'hello',
    name: 'hello',
    environment: 'local',
    domains: ['http://127.0.0.1:19900'],
    plugins: [{ id: 'hello-plugin', version: '1.0.0', exports: ['shell', 'client', 'host'] }],
  };
  writeFileSync(appJsonPath, `${JSON.stringify(appJson, null, 2)}\n`, 'utf8');
  await buildApp({
    appJsonPath,
    workDir,
    pluginDirs: { 'hello-plugin': helloPluginDir() },
  });
  indexHtml = artifactBytes(workDir, 'index-html').bytes.toString('utf8');
  clientBytes = artifactBytes(workDir, 'client-script').bytes;
});

test.describe('P20-B: assembled index.html SRI', () => {
  test('the injected client module script declares integrity bound to the actual artifact bytes', () => {
    const tag = /<script type="module" src="\/assets\/([0-9a-f]{64})\.js" integrity="([^"]+)"><\/script>/.exec(
      indexHtml,
    );
    expect(tag, 'assembled index.html must carry the integrity-bound client script tag').not.toBeNull();
    const integrity = tag?.[2] ?? '';
    expect(integrity).toBe(integrityForBytes(clientBytes));
    expect(integrity.startsWith('sha256-')).toBe(true);
  });

  test('verifyAssembledHtmlIntegrity accepts the built html against the real artifact bytes', () => {
    const verified = verifyAssembledHtmlIntegrity({
      html: indexHtml,
      resolveRef: (url) => (url.endsWith('.js') ? { bytes: clientBytes } : undefined),
      where: 'index-html',
    });
    expect(verified.verifiedRefs.length, 'the client script ref is verified').toBe(1);
  });

  test('tampered bytes are refused: declared integrity must match the referenced bytes', () => {
    const tampered = Buffer.concat([clientBytes, Buffer.from('\n// tampered\n', 'utf8')]);
    expect(() =>
      verifyAssembledHtmlIntegrity({
        html: indexHtml,
        resolveRef: (url) => (url.endsWith('.js') ? { bytes: tampered } : undefined),
        where: 'index-html',
      }),
    ).toThrow(/integrity mismatch/);
  });

  test('an integrity-less external script reference is refused', () => {
    const stripped = indexHtml.replace(/ integrity="[^"]+"/, '');
    expect(stripped, 'fixture mutation must remove the integrity attribute').not.toBe(indexHtml);
    expect(() =>
      verifyAssembledHtmlIntegrity({
        html: stripped,
        resolveRef: (url) => (url.endsWith('.js') ? { bytes: clientBytes } : undefined),
        where: 'index-html',
      }),
    ).toThrow(/missing integrity/);
  });

  test('the exempt surface is pinned and inline JSON/style/data references need no integrity', () => {
    expect(SRI_EXEMPT_SURFACES).toEqual([
      'inline <script type="application/json"> data blocks',
      'inline <style> blocks',
      'data: URL references',
      'same-document navigation links',
    ]);
    const exemptHtml =
      '<!doctype html><html><head><style>p{color:red}</style></head><body>' +
      '<script id="aiapp-views" type="application/json">{"default":"a"}</script>' +
      '<img src="data:image/png;base64,AAAA" alt="mark">' +
      '<a href="/guide/faq">faq</a>' +
      '</body></html>';
    const verified = verifyAssembledHtmlIntegrity({
      html: exemptHtml,
      resolveRef: () => undefined,
      where: 'exempt-html',
    });
    expect(verified.verifiedRefs).toEqual([]);
  });

  test('commented-out resource references are inert for both gates', () => {
    const commented = [
      '<!doctype html><html><head>',
      '<!-- <link rel="stylesheet" href="does-not-exist.css"> -->',
      '</head><body>',
      '<!-- <script src="https://cdn.example.com/x.js"></script> -->',
      '</body></html>',
    ].join('\n');
    expect(() =>
      assertHtmlWithinCspSurface({ html: commented, where: 'commented-html' }),
    ).not.toThrow();
    expect(
      verifyAssembledHtmlIntegrity({ html: commented, resolveRef: () => undefined, where: 'commented-html' })
        .verifiedRefs,
    ).toEqual([]);
  });

  test('an unknown (unresolvable) script reference is refused fail-closed', () => {    const foreign = indexHtml.replace(
      /<script type="module" src="\/assets\/[0-9a-f]{64}\.js" integrity="[^"]+"><\/script>/,
      '<script type="module" src="/assets/ff00.js" integrity="sha256-AAAA"></script>',
    );
    expect(() =>
      verifyAssembledHtmlIntegrity({
        html: foreign,
        resolveRef: () => undefined,
        where: 'index-html',
      }),
    ).toThrow(/unresolvable/);
  });
});

test.describe('P20-B: CSP surface consistency', () => {
  test('the built index.html stays within the served CSP surface', () => {
    expect(() => assertHtmlWithinCspSurface({ html: indexHtml, where: 'index-html' })).not.toThrow();
  });

  test('an external (non-self) script reference exceeds the CSP surface and is refused', () => {
    expect(() =>
      assertHtmlWithinCspSurface({
        html: '<!doctype html><html><body><script src="https://cdn.example.com/x.js"></script></body></html>',
        where: 'foreign-html',
      }),
    ).toThrow(ContractError);
  });

  test('an executable inline script exceeds the CSP surface and is refused', () => {
    expect(() =>
      assertHtmlWithinCspSurface({
        html: '<!doctype html><html><body><script>alert(1)</script></body></html>',
        where: 'inline-html',
      }),
    ).toThrow(ContractError);
    expect(() =>
      assertHtmlWithinCspSurface({
        html: '<!doctype html><html><body><script type="module">export default 1;</script></body></html>',
        where: 'inline-module-html',
      }),
    ).toThrow(ContractError);
  });

  test('an external stylesheet reference exceeds the CSP surface and is refused', () => {
    expect(() =>
      assertHtmlWithinCspSurface({
        html:
          '<!doctype html><html><head><link rel="stylesheet" href="https://cdn.example.com/x.css"></head><body></body></html>',
        where: 'foreign-css-html',
      }),
    ).toThrow(ContractError);
  });
});
