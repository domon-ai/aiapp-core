import { expect, test } from '@playwright/test';
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertArtifactTreeHygiene } from '../../src/build/artifact-hygiene.js';
import { buildApp } from '../../src/build/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../../src/control/index.js';
import { launchDev } from '../../src/launcher/index.js';
import {
  DEFAULT_LOCAL_SYNTHETIC_SECRET,
  mintSyntheticSessionToken,
} from '../../src/runtime/identity.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

type DevHandle = Awaited<ReturnType<typeof launchDev>>;

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HELLO_APP_JSON = join(REPO_ROOT, 'examples', 'hello', 'app.json');
const HELLO_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'hello', 'plugin');
const PUBLIC_DETAIL_APP_JSON = join(REPO_ROOT, 'examples', 'public-detail', 'app.json');
const PUBLIC_DETAIL_PLUGIN_DIR = join(REPO_ROOT, 'examples', 'public-detail', 'plugin');
const REACT_FS_DIR = join(REPO_ROOT, 'examples', 'react-first-screen');

let PORT_APP_A = 19715;
let PORT_APP_B = 19716;
let PORT_CONCURRENT_STUB = 19717;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    const picked = new Set<number>();
    PORT_APP_A = await pickPort({ exclude: picked });
    picked.add(PORT_APP_A);
    PORT_APP_B = await pickPort({ exclude: picked });
    picked.add(PORT_APP_B);
    PORT_CONCURRENT_STUB = await pickPort({ exclude: picked });
    picked.add(PORT_CONCURRENT_STUB);
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts([PORT_APP_A, PORT_APP_B, PORT_CONCURRENT_STUB]);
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

function rewriteAppConfig(
  srcPath: string,
  dstPath: string,
  overrides: Record<string, unknown>,
): void {
  const base = parseJsonRecord(readFileSync(srcPath, 'utf8'), srcPath);
  writeFileSync(dstPath, `${JSON.stringify({ ...base, ...overrides }, null, 2)}\n`, 'utf8');
}

function assertNoSymlinksOrTempResidue(rootDir: string): void {
  const visit = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const fullPath = join(dir, name);
      const st = lstatSync(fullPath);
      expect(st.isSymbolicLink(), `unexpected symlink at ${fullPath}`).toBe(false);
      expect(name.endsWith('.tmp') || name.startsWith('.tmp-'), `unexpected temp residue ${fullPath}`).toBe(false);
      if (st.isDirectory()) {
        visit(fullPath);
      }
    }
  };
  visit(rootDir);
}

test.describe('Epoch 2 Wave 7: dual-origin isolation and concurrent buildApp determinism', () => {
  test('1. real workerd + Chromium: dual-origin localStorage/cookie isolation and foreign releaseId / cross-origin refusal', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w7-isolation-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const originA = `http://127.0.0.1:${PORT_APP_A}`;
    const originB = `http://127.0.0.1:${PORT_APP_B}`;

    const appAJson = join(scratch, 'hello-a.app.json');
    const appBJson = join(scratch, 'detail-b.app.json');
    rewriteAppConfig(HELLO_APP_JSON, appAJson, { domains: [originA] });
    rewriteAppConfig(PUBLIC_DETAIL_APP_JSON, appBJson, { domains: [originB] });

    const buildA = await buildApp({
      appJsonPath: appAJson,
      workDir,
      pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
    });
    runMigrations(dbPath);
    prepareDshKernel({ dbPath, workDir, version: '0.2.2-rc.4' });
    initHello({ dbPath, workDir, allowedOrigins: [originA] });

    const buildB = await buildApp({
      appJsonPath: appBJson,
      workDir,
      pluginDirs: { 'pd-plugin': PUBLIC_DETAIL_PLUGIN_DIR },
    });
    initHello({ dbPath, workDir, allowedOrigins: [originB] });

    const tokenA = mintSyntheticSessionToken(
      { id: 'w7-user-a', scopes: ['greet'], releaseId: buildA.releaseId, generation: 0 },
      DEFAULT_LOCAL_SYNTHETIC_SECRET,
    );
    const tokenB = mintSyntheticSessionToken(
      { id: 'w7-user-b', scopes: ['greet'], releaseId: buildB.releaseId, generation: 0 },
      DEFAULT_LOCAL_SYNTHETIC_SECRET,
    );

    let devHandle: DevHandle | undefined;
    const context = await browser.newContext();
    try {
      devHandle = await launchDev({
        dbPath,
        workDir,
        ports: [PORT_APP_A, PORT_APP_B],
      });

      await context.addCookies([{ name: 'aiapp_session', value: tokenA, url: originA }]);
      const pageA = await context.newPage();
      await pageA.goto(originA, { waitUntil: 'networkidle' });
      await pageA.evaluate('localStorage.setItem("ep2_w7_isolation_key", "origin-a-secret")');

      const pageB = await context.newPage();
      await pageB.goto(originB, { waitUntil: 'networkidle' });
      const leakedStorage = await pageB.evaluate(
        'localStorage.getItem("ep2_w7_isolation_key")',
      );
      expect(leakedStorage).toBeNull();

      const ownHostPromise = pageA.waitForResponse(
        (res) => res.url() === `${originA}/host/greet` && res.request().method() === 'POST',
      );
      await pageA.click('#hello-button');
      const ownHostResp = await ownHostPromise;
      expect(ownHostResp.status()).toBe(200);

      const crossOriginBlocked = await pageB.evaluate(async (targetUrl) => {
        try {
          const res = await fetch(targetUrl, {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'cross-origin' }),
          });
          return { blocked: false, status: res.status };
        } catch {
          return { blocked: true, status: 0 };
        }
      }, `${originA}/host/greet`);
      expect(crossOriginBlocked.blocked).toBe(true);

      const crossOriginServerResp = await fetch(`${originA}/host/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: originB,
          cookie: `aiapp_session=${tokenA}`,
        },
        body: JSON.stringify({ name: 'cross-origin-server' }),
      });
      expect(crossOriginServerResp.headers.get('access-control-allow-origin')).toBeNull();

      const wrongReleaseResp = await fetch(`${originA}/host/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-page-release': buildB.releaseId,
          'x-aiapp-host-interface': '1',
        },
        body: JSON.stringify({ name: 'wrong-release' }),
      });
      expect(wrongReleaseResp.status).toBe(409);
      expect(parseJsonRecord(await wrongReleaseResp.text(), 'wrong release 409')).toEqual({
        error: 'reload_required',
      });

      const foreignTokenResp = await fetch(`${originA}/host/greet`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `aiapp_session=${tokenB}`,
        },
        body: JSON.stringify({ name: 'foreign-token' }),
      });
      expect(foreignTokenResp.status).toBe(401);
    } finally {
      await context.close();
      if (devHandle) {
        await devHandle.close();
      }
      await expectPortBindable(PORT_APP_A);
      await expectPortBindable(PORT_APP_B);
    }
  });

  test('2. concurrent buildApp of examples/hello and examples/react-first-screen is deterministic with zero symlinks or temp residue', async () => {
    const scratch = createScratchDir('ep2-w7-concurrent-build-');
    const helloAppJson = join(scratch, 'hello.app.json');
    const reactAppJson = join(scratch, 'react-first-screen.app.json');
    rewriteAppConfig(HELLO_APP_JSON, helloAppJson, {
      domains: [`http://127.0.0.1:${PORT_CONCURRENT_STUB}`],
    });
    rewriteAppConfig(join(REACT_FS_DIR, 'app.json'), reactAppJson, {
      domains: [`http://127.0.0.1:${PORT_CONCURRENT_STUB}`],
    });

    const reactPluginDirs: Record<string, string> = {
      'react-first-screen-shell': join(REACT_FS_DIR, 'shell'),
      'react-first-screen-client': join(REACT_FS_DIR, 'client'),
      'react-first-screen-deferred': join(REACT_FS_DIR, 'deferred'),
      'react-first-screen-host': join(REACT_FS_DIR, 'host'),
    };

    const helloWork1 = join(scratch, 'hello-1');
    const helloWork2 = join(scratch, 'hello-2');
    const reactWork1 = join(scratch, 'react-1');
    const reactWork2 = join(scratch, 'react-2');

    const [hello1, hello2, react1, react2] = await Promise.all([
      buildApp({
        appJsonPath: helloAppJson,
        workDir: helloWork1,
        pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
      }),
      buildApp({
        appJsonPath: helloAppJson,
        workDir: helloWork2,
        pluginDirs: { 'hello-plugin': HELLO_PLUGIN_DIR },
      }),
      buildApp({
        appJsonPath: reactAppJson,
        workDir: reactWork1,
        pluginDirs: reactPluginDirs,
      }),
      buildApp({
        appJsonPath: reactAppJson,
        workDir: reactWork2,
        pluginDirs: reactPluginDirs,
      }),
    ]);

    expect(hello1.releaseId).toBe(hello2.releaseId);
    expect(hello1.lock.artifacts).toEqual(hello2.lock.artifacts);
    expect(react1.releaseId).toBe(react2.releaseId);
    expect(react1.lock.artifacts).toEqual(react2.lock.artifacts);

    for (const workDir of [helloWork1, helloWork2, reactWork1, reactWork2]) {
      assertNoSymlinksOrTempResidue(workDir);
      expect(assertArtifactTreeHygiene({ rootDir: join(workDir, 'artifacts') }).violations).toEqual([]);
    }
  });
});
