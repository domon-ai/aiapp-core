import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { startScopedHostLifecycleServer } from '../../examples/scoped-host-lifecycle/demo/dev.js';
import { buildApp, buildPackageExport } from '../../src/build/index.js';
import {
  initHello,
  publishExport,
  readPublishedExport,
  runMigrations,
} from '../../src/control/index.js';
import { startDevServer, type DevServer } from '../../src/runtime/entry.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const SHARE_DIR = join(REPO_ROOT, 'examples', 'published-guide-share');

let PORT_A10_PROVIDER = 19710;
let PORT_A10_CONSUMER = 19711;
let PORT_A11_SCOPED = 19712;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    const picked = new Set<number>();
    PORT_A10_PROVIDER = await pickPort({ exclude: picked });
    picked.add(PORT_A10_PROVIDER);
    PORT_A10_CONSUMER = await pickPort({ exclude: picked });
    picked.add(PORT_A10_CONSUMER);
    PORT_A11_SCOPED = await pickPort({ exclude: picked });
    picked.add(PORT_A11_SCOPED);
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts([PORT_A10_PROVIDER, PORT_A10_CONSUMER, PORT_A11_SCOPED]);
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

function sha256Of(bytes: Buffer | string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

test.describe('Epoch 2 Wave 9: A10 published public page reuse and A11 scoped host isolation E2E', () => {
  test('1. A10 published-guide-share: cross-app public-page reuse in real Chromium after provider source deletion', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w9-a10-');
    const catalogDir = join(scratch, 'catalog-work');
    const catalogDbPath = join(scratch, 'catalog.sqlite');
    const providerDbPath = join(scratch, 'provider.sqlite');
    const consumerDbPath = join(scratch, 'consumer.sqlite');
    const providerWorkDir = join(scratch, 'provider-work');
    const consumerWorkDir = join(scratch, 'consumer-work');
    const stagedProviderPlugin = join(scratch, 'staged-provider-plugin');
    cpSync(join(SHARE_DIR, 'provider-plugin'), stagedProviderPlugin, { recursive: true });

    const providerOrigin = `http://127.0.0.1:${PORT_A10_PROVIDER}`;
    const consumerOrigin = `http://127.0.0.1:${PORT_A10_CONSUMER}`;

    runMigrations(catalogDbPath);
    const guidePkg = await buildPackageExport({
      pluginDir: stagedProviderPlugin,
      exportName: 'guide',
    });
    const published = publishExport({
      dbPath: catalogDbPath,
      workDir: catalogDir,
      item: guidePkg,
      providerAppId: 'guide-provider-app',
    });

    const providerRaw = parseJsonRecord(
      readFileSync(join(SHARE_DIR, 'provider-app.json'), 'utf8'),
      'provider-app.json',
    );
    const providerAppJson = join(scratch, 'provider-app.json');
    writeFileSync(
      providerAppJson,
      `${JSON.stringify({ ...providerRaw, domains: [providerOrigin] }, null, 2)}\n`,
      'utf8',
    );

    const providerBuild = await buildApp({
      appJsonPath: providerAppJson,
      workDir: providerWorkDir,
      pluginDirs: { 'published-guide-provider': stagedProviderPlugin },
    });
    initHello({ dbPath: providerDbPath, workDir: providerWorkDir, allowedOrigins: [providerOrigin] });

    rmSync(stagedProviderPlugin, { recursive: true, force: true });

    const readItem = readPublishedExport({
      dbPath: catalogDbPath,
      workDir: catalogDir,
      packageId: 'published-guide-provider',
      version: '1.0.0',
      exportName: 'guide',
    });
    const consumerTemplate = readFileSync(join(SHARE_DIR, 'consumer-app.template.json'), 'utf8')
      .replace('__PUBLISHED_GUIDE_DIGEST__', published.artifactDigest);
    const consumerRaw = parseJsonRecord(consumerTemplate, 'consumer-app.template.json');
    const consumerAppJson = join(scratch, 'consumer-app.json');
    writeFileSync(
      consumerAppJson,
      `${JSON.stringify({ ...consumerRaw, domains: [consumerOrigin] }, null, 2)}\n`,
      'utf8',
    );

    const consumerBuild = await buildApp({
      appJsonPath: consumerAppJson,
      workDir: consumerWorkDir,
      pluginDirs: { 'published-guide-consumer': join(SHARE_DIR, 'consumer-plugin') },
      publishedExports: [readItem],
    });
    initHello({ dbPath: consumerDbPath, workDir: consumerWorkDir, allowedOrigins: [consumerOrigin] });

    expect(consumerBuild.releaseId).not.toBe(providerBuild.releaseId);

    let providerServer: DevServer | undefined;
    let consumerServer: DevServer | undefined;
    const context = await browser.newContext();
    try {
      providerServer = await startDevServer({
        dbPath: providerDbPath,
        workDir: providerWorkDir,
        port: PORT_A10_PROVIDER,
      });
      consumerServer = await startDevServer({
        dbPath: consumerDbPath,
        workDir: consumerWorkDir,
        port: PORT_A10_CONSUMER,
      });

      const providerPage = await context.newPage();
      const providerDocResp = await providerPage.goto(`${providerOrigin}/docs/guide`, {
        waitUntil: 'domcontentloaded',
      });
      expect(providerDocResp?.status()).toBe(200);
      const providerHtml = await providerPage.content();
      expect(providerHtml).not.toContain('<script');

      const consumerPage = await context.newPage();
      const consumerDocResp = await consumerPage.goto(`${consumerOrigin}/learn/start`, {
        waitUntil: 'domcontentloaded',
      });
      expect(consumerDocResp?.status()).toBe(200);
      const consumerHtml = await consumerPage.content();
      expect(consumerHtml).not.toContain('<script');

      const rawProviderResp = await fetch(`${providerOrigin}/docs/guide`);
      const rawConsumerResp = await fetch(`${consumerOrigin}/learn/start`);
      expect(rawProviderResp.status).toBe(200);
      expect(rawConsumerResp.status).toBe(200);
      expect(rawProviderResp.headers.get('link')).toBe(
        `<${providerOrigin}/docs/guide>; rel="canonical"`,
      );
      expect(rawConsumerResp.headers.get('link')).toBe(
        `<${consumerOrigin}/learn/start>; rel="canonical"`,
      );
      const providerBytes = Buffer.from(await rawProviderResp.arrayBuffer());
      const consumerBytes = Buffer.from(await rawConsumerResp.arrayBuffer());
      expect(sha256Of(providerBytes)).toBe(published.artifactDigest);
      expect(sha256Of(consumerBytes)).toBe(published.artifactDigest);

      const unselectedResp = await fetch(`${consumerOrigin}/docs/guide`);
      expect(unselectedResp.status).toBe(404);
    } finally {
      await context.close();
      if (consumerServer) {
        await consumerServer.close();
      }
      if (providerServer) {
        await providerServer.close();
      }
      await expectPortBindable(PORT_A10_PROVIDER);
      await expectPortBindable(PORT_A10_CONSUMER);
    }
  });

  test('2. A11 scoped-host-lifecycle: Alice and Bob share releaseId/hostKey with strict per-user isolation and forged userId 401 refusal', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w9-a11-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const storePath = join(scratch, 'store.sqlite');

    const handle = await startScopedHostLifecycleServer({
      port: PORT_A11_SCOPED,
      workDir,
      dbPath,
      storePath,
    });

    const contextAlice = await browser.newContext();
    const contextBob = await browser.newContext();
    try {
      await contextAlice.addCookies([
        { name: 'aiapp_session', value: handle.aliceToken, url: handle.url },
      ]);
      await contextBob.addCookies([
        { name: 'aiapp_session', value: handle.bobToken, url: handle.url },
      ]);

      const pageAlice = await contextAlice.newPage();
      const pageBob = await contextBob.newPage();
      await pageAlice.goto(handle.url, { waitUntil: 'networkidle' });
      await pageBob.goto(handle.url, { waitUntil: 'networkidle' });

      const disablePromise = pageAlice.waitForResponse(
        (res) => res.url() === `${handle.url}/host/setGroupEnabled` && res.request().method() === 'POST',
      );
      await pageAlice.click('[data-testid="toggle-disable"]');
      const disableResp = await disablePromise;
      expect(disableResp.status()).toBe(200);
      expect(parseJsonRecord(await disableResp.text(), 'alice disable').persisted).toBe(true);

      const aliceBlockedPromise = pageAlice.waitForResponse(
        (res) => res.url() === `${handle.url}/host/runFormatPack` && res.request().method() === 'POST',
      );
      await pageAlice.click('[data-testid="run-format-pack"]');
      const aliceBlockedResp = await aliceBlockedPromise;
      expect(parseJsonRecord(await aliceBlockedResp.text(), 'alice blocked').code).toBe(
        'contribution_group_not_mounted',
      );

      const bobOkPromise = pageBob.waitForResponse(
        (res) => res.url() === `${handle.url}/host/runFormatPack` && res.request().method() === 'POST',
      );
      await pageBob.click('[data-testid="run-format-pack"]');
      const bobOkResp = await bobOkPromise;
      expect(bobOkResp.status()).toBe(200);
      expect(parseJsonRecord(await bobOkResp.text(), 'bob ok').executed).toBe(true);

      const enablePromise = pageAlice.waitForResponse(
        (res) => res.url() === `${handle.url}/host/setGroupEnabled` && res.request().method() === 'POST',
      );
      await pageAlice.click('[data-testid="toggle-enable"]');
      const enableResp = await enablePromise;
      expect(enableResp.status()).toBe(200);

      const aliceRecoveredPromise = pageAlice.waitForResponse(
        (res) => res.url() === `${handle.url}/host/runFormatPack` && res.request().method() === 'POST',
      );
      await pageAlice.click('[data-testid="run-format-pack"]');
      const aliceRecoveredResp = await aliceRecoveredPromise;
      expect(aliceRecoveredResp.status()).toBe(200);
      expect(parseJsonRecord(await aliceRecoveredResp.text(), 'alice recovered').executed).toBe(true);

      const forgedWriteResp = await fetch(`${handle.url}/host/setGroupEnabled`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: 'aiapp_session=forged.tampered.signature',
          'x-aiapp-user-id': 'bob',
        },
        body: JSON.stringify({ groupId: 'text-format-pack', enabled: false }),
      });
      const forgedWriteBody = parseJsonRecord(await forgedWriteResp.text(), 'forged write');
      expect(forgedWriteBody.ok).toBe(false);
      expect(forgedWriteBody.persisted).toBe(false);

      const anonReadResp = await fetch(`${handle.url}/host/getSelection`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-aiapp-user-id': 'alice',
        },
        body: JSON.stringify({}),
      });
      const anonReadBody = parseJsonRecord(await anonReadResp.text(), 'anon read');
      expect(anonReadBody.ok).toBe(false);

      const bobAfterForgedPromise = pageBob.waitForResponse(
        (res) => res.url() === `${handle.url}/host/runFormatPack` && res.request().method() === 'POST',
      );
      await pageBob.click('[data-testid="run-format-pack"]');
      const bobAfterForgedResp = await bobAfterForgedPromise;
      expect(bobAfterForgedResp.status()).toBe(200);
      expect(parseJsonRecord(await bobAfterForgedResp.text(), 'bob after forged').executed).toBe(true);
    } finally {
      await contextBob.close();
      await contextAlice.close();
      await handle.cleanup();
      await expectPortBindable(PORT_A11_SCOPED);
    }
  });
});
