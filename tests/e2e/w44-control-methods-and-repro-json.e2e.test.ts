import { expect, test } from '@playwright/test';
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildApp } from '../../src/build/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../../src/control/index.js';
import { startDevServer, type DevServer } from '../../src/runtime/entry.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HELLO_APP_JSON = join(REPO_ROOT, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'hello', 'plugin');

let PORT_APP = 19600;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    PORT_APP = await pickPort();
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts(PORT_APP);
  }
});

const tempDirs: string[] = [];

function createScratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonRecord(raw: string, label: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) {
    throw new Error(`${label}: expected JSON object`);
  }
  return parsed;
}

async function fetchJsonRecord(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const res = await fetch(url, init);
  const parsed: unknown = JSON.parse(await res.text());
  expect(isRecord(parsed)).toBe(true);
  if (!isRecord(parsed)) {
    throw new Error(`${url}: expected JSON object body`);
  }
  return parsed;
}

interface HeaderProbe {
  readonly status: number;
  readonly cacheControl: string | null;
  readonly nosniff: string | null;
  readonly allow: string | null;
  readonly contentType: string | null;
  readonly setCookie: string | null;
  readonly bodyText: string;
}

async function probeControlRoute(
  origin: string,
  route: string,
  init: { method: string; headers?: Record<string, string>; body?: string } = { method: 'GET' },
): Promise<HeaderProbe> {
  const res = await fetch(`${origin}${route}`, {
    method: init.method,
    ...(init.headers !== undefined ? { headers: init.headers } : {}),
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
  return {
    status: res.status,
    cacheControl: res.headers.get('cache-control'),
    nosniff: res.headers.get('x-content-type-options'),
    allow: res.headers.get('allow'),
    contentType: res.headers.get('content-type'),
    setCookie: res.headers.get('set-cookie'),
    bodyText: await res.text(),
  };
}

interface BuildDriverResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runBuildDriver(driverPath: string, requestPath: string): Promise<BuildDriverResult> {
  const tsxCli = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [tsxCli, driverPath, REPO_ROOT, requestPath],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const code: unknown = error.code;
        if (typeof code === 'number') {
          resolve({ code, stdout, stderr });
          return;
        }
        reject(new Error(`build driver failed to spawn: ${error.message}${stderr ? `\nstderr: ${stderr}` : ''}`));
      },
    );
  });
}

const BUILD_DRIVER_SOURCE = `
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [repoRoot, requestPath] = process.argv.slice(2);
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const parsedRequest = JSON.parse(readFileSync(requestPath, 'utf8'));
if (!isRecord(parsedRequest)) {
  process.stderr.write('build request must be a JSON object\\n');
  process.exit(2);
}
const buildModule = await import(pathToFileURL(join(repoRoot, 'src', 'build', 'index.ts')).href);
if (typeof buildModule.buildApp !== 'function') {
  process.stderr.write('buildApp export missing\\n');
  process.exit(2);
}
try {
  const result = await buildModule.buildApp(parsedRequest);
  const releaseId = isRecord(result) && typeof result.releaseId === 'string' ? result.releaseId : null;
  process.stdout.write(JSON.stringify({ ok: true, releaseId }));
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
`;

interface BuildRequestSpec {
  readonly appJsonPath: string;
  readonly workDir: string;
  readonly pluginDirs: Record<string, string>;
}

function writeBuildRequest(dir: string, spec: BuildRequestSpec): string {
  const requestPath = join(dir, 'build-request.json');
  writeFileSync(requestPath, `${JSON.stringify(spec, null, 2)}\n`, 'utf8');
  return requestPath;
}

async function runSpecBuild(spec: BuildRequestSpec, scratch: string): Promise<BuildDriverResult> {
  const driverPath = join(scratch, 'build-driver.mjs');
  writeFileSync(driverPath, BUILD_DRIVER_SOURCE, 'utf8');
  const requestPath = writeBuildRequest(scratch, spec);
  return await runBuildDriver(driverPath, requestPath);
}

/** Splice one literal JSON key right after the document's opening brace, so
 * the serialized text carries a real own property even for `__proto__` (an
 * object-literal or property assignment would mutate the prototype instead). */
function spliceTopLevelKey(rawText: string, key: string, valueJson: string): string {
  const replaced = rawText.replace('{', `{ "${key}": ${valueJson},`);
  if (replaced === rawText) {
    throw new Error(`spliceTopLevelKey: no opening brace in ${rawText.slice(0, 40)}`);
  }
  return replaced;
}

test.describe('Epoch 3 Wave 2: /_aiapp control-method gates and repro-json E2E', () => {
  test('1. real workerd: /_aiapp/* 405+Allow+no-store+nosniff, demo-session 415 with zero session issuance, mint main flow with exact stats accounting', async () => {
    const scratch = createScratchDir('ep3-w2-gates-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const origin = `http://127.0.0.1:${PORT_APP}`;

    const appJson = join(scratch, 'hello.app.json');
    const base = parseJsonRecord(readFileSync(HELLO_APP_JSON, 'utf8'), HELLO_APP_JSON);
    writeFileSync(appJson, `${JSON.stringify({ ...base, domains: [origin] }, null, 2)}\n`, 'utf8');

    await buildApp({
      appJsonPath: appJson,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [origin] });

    let server: DevServer | undefined;
    try {
      server = await startDevServer({
        dbPath,
        workDir,
        port: PORT_APP,
        demoSessionUser: { id: 'w44-demo-user', scopes: ['greet'] },
      });

      for (const [route, allowed] of [
        ['/_aiapp/health', 'GET'],
        ['/_aiapp/stats', 'GET'],
      ] as const) {
        for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
          const res = await probeControlRoute(origin, route, { method });
          expect(res.status, `${method} ${route}`).toBe(405);
          expect(res.allow, `${method} ${route}`).toBe(allowed);
          expect(res.cacheControl, `${method} ${route}`).toBe('no-store');
          expect(res.nosniff, `${method} ${route}`).toBe('nosniff');
          expect(res.contentType, `${method} ${route}`).toContain('application/json');
          const payload = parseJsonRecord(res.bodyText, `${method} ${route}`);
          expect(payload['error']).toBe('method-not-allowed');
        }
      }

      for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
        const res = await probeControlRoute(origin, '/_aiapp/demo-session', { method });
        expect(res.status, `${method} demo-session`).toBe(405);
        expect(res.allow, `${method} demo-session`).toBe('POST');
        expect(res.cacheControl, `${method} demo-session`).toBe('no-store');
        expect(res.nosniff, `${method} demo-session`).toBe('nosniff');
        expect((parseJsonRecord(res.bodyText, `${method} demo-session`))['error']).toBe('method-not-allowed');
      }

      for (const route of ['/_aiapp/health', '/_aiapp/stats', '/_aiapp/demo-session']) {
        const head = await probeControlRoute(origin, route, { method: 'HEAD' });
        expect(head.status, `HEAD ${route}`).toBe(404);
        expect(head.allow, `HEAD ${route}`).toBeNull();
      }
      for (const [method, path] of [
        ['GET', '/_aiapp/unknown'],
        ['POST', '/_aiapp/unknown'],
      ] as const) {
        const unknown = await probeControlRoute(origin, path, { method });
        expect(unknown.status, `${method} ${path}`).toBe(404);
        expect(unknown.allow, `${method} ${path}`).toBeNull();
      }

      const statsA = await fetchJsonRecord(`${origin}/_aiapp/stats`);

      const mint = await probeControlRoute(origin, '/_aiapp/demo-session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(mint.status).toBe(200);
      expect(mint.setCookie).not.toBeNull();
      expect(mint.setCookie?.startsWith('aiapp_session=')).toBe(true);

      const rejectionProbes = [
        { headers: { 'content-type': 'text/plain' }, body: 'not-json' },
        { headers: undefined, body: '{"noType":true}' },
        { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: undefined },
      ] as const;
      for (const [index, probeInit] of rejectionProbes.entries()) {
        const res = await probeControlRoute(origin, '/_aiapp/demo-session', {
          method: 'POST',
          headers: probeInit.headers,
          ...(probeInit.body !== undefined ? { body: probeInit.body } : {}),
        });
        expect(res.status, `415 probe ${index}`).toBe(415);
        expect(res.cacheControl, `415 probe ${index}`).toBe('no-store');
        expect(res.nosniff, `415 probe ${index}`).toBe('nosniff');
        expect((parseJsonRecord(res.bodyText, `415 probe ${index}`))['error']).toBe('unsupported-media-type');
        expect(res.setCookie, `415 probe ${index} must mint nothing`).toBeNull();
      }

      const statsB = await fetchJsonRecord(`${origin}/_aiapp/stats`);
      const requestsA: unknown = statsA['requests'];
      const requestsB: unknown = statsB['requests'];
      expect(typeof requestsA).toBe('number');
      expect(typeof requestsB).toBe('number');
      expect((requestsB as number) - (requestsA as number)).toBe(5);

      for (const field of ['hostDispatches', 'serviceDispatches', 'businessDispatches']) {
        const before: unknown = statsA[field];
        const after: unknown = statsB[field];
        expect(typeof before).toBe('number');
        expect(typeof after).toBe('number');
        expect((after as number) - (before as number), `${field} delta`).toBe(0);
      }
    } finally {
      if (server) {
        await server.close();
      }
      await expectPortBindable(PORT_APP);
    }
  });

  test('2. repro-json: build subprocess rejects pollution keys fail-closed and produces byte-identical lock.json across two clean builds', async () => {
    const scratch = createScratchDir('ep3-w2-repro-');

    const pollutedAppText = spliceTopLevelKey(readFileSync(HELLO_APP_JSON, 'utf8'), '__proto__', '{"spliced": true}');
    const pollutedAppJson = join(scratch, 'app-polluted.json');
    writeFileSync(pollutedAppJson, pollutedAppText, 'utf8');
    const pollutedAppWorkDir = join(scratch, 'work-app-polluted');
    const appFailure = await runSpecBuild(
      { appJsonPath: pollutedAppJson, workDir: pollutedAppWorkDir, pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR } },
      scratch,
    );
    expect(appFailure.code).toBe(1);
    expect(appFailure.stderr).toContain('prototype-pollution key');
    expect(appFailure.stderr).toContain('__proto__');
    expect(appFailure.stderr).toContain('app declaration');
    expect(existsSync(join(pollutedAppWorkDir, 'lock.json'))).toBe(false);

    const pollutedPluginDir = join(scratch, 'plugin-polluted');
    cpSync(HELLO_PLUGIN_DIR, pollutedPluginDir, { recursive: true });
    const pollutedPluginText = spliceTopLevelKey(
      readFileSync(join(pollutedPluginDir, 'plugin.json'), 'utf8'),
      'prototype',
      '{"polluted": true}',
    );
    writeFileSync(join(pollutedPluginDir, 'plugin.json'), pollutedPluginText, 'utf8');
    const cleanAppJson = join(scratch, 'app-clean.json');
    writeFileSync(cleanAppJson, readFileSync(HELLO_APP_JSON, 'utf8'), 'utf8');
    const pollutedPluginWorkDir = join(scratch, 'work-plugin-polluted');
    const pluginFailure = await runSpecBuild(
      { appJsonPath: cleanAppJson, workDir: pollutedPluginWorkDir, pluginDirs: { 'hello-plugin': pollutedPluginDir } },
      scratch,
    );
    expect(pluginFailure.code).toBe(1);
    expect(pluginFailure.stderr).toContain('prototype-pollution key');
    expect(pluginFailure.stderr).toContain('prototype');
    expect(pluginFailure.stderr).toContain('plugin manifest');
    expect(existsSync(join(pollutedPluginWorkDir, 'lock.json'))).toBe(false);

    const cleanBuildA = await runSpecBuild(
      { appJsonPath: cleanAppJson, workDir: join(scratch, 'work-clean-a'), pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR } },
      scratch,
    );
    expect(cleanBuildA.code).toBe(0);
    const cleanBuildB = await runSpecBuild(
      { appJsonPath: cleanAppJson, workDir: join(scratch, 'work-clean-b'), pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR } },
      scratch,
    );
    expect(cleanBuildB.code).toBe(0);

    const parsedA: unknown = JSON.parse(cleanBuildA.stdout);
    const parsedB: unknown = JSON.parse(cleanBuildB.stdout);
    expect(isRecord(parsedA)).toBe(true);
    expect(isRecord(parsedB)).toBe(true);
    if (!isRecord(parsedA) || !isRecord(parsedB)) {
      throw new Error('build driver output must be JSON objects');
    }
    const releaseIdA: unknown = parsedA['releaseId'];
    const releaseIdB: unknown = parsedB['releaseId'];
    expect(typeof releaseIdA).toBe('string');
    expect(releaseIdA).toBe(releaseIdB);

    const lockBytesA = readFileSync(join(scratch, 'work-clean-a', 'lock.json'));
    const lockBytesB = readFileSync(join(scratch, 'work-clean-b', 'lock.json'));
    expect(lockBytesA.equals(lockBytesB)).toBe(true);

    const lockText = lockBytesA.toString('utf8');
    const topLevelKeys = [...lockText.matchAll(/^ {2}"([^"]+)":/gm)].map((match) => match[1] ?? '');
    expect(topLevelKeys.length).toBeGreaterThan(0);
    expect(topLevelKeys).toEqual([...topLevelKeys].sort());
  });
});
