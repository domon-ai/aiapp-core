import { expect, test } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startScopedHostLifecycleServer } from '../../examples/scoped-host-lifecycle/demo/dev.js';
import { revokeRelease } from '../../src/control/index.js';
import { startDevServer, type DevServer } from '../../src/runtime/entry.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

let PORT_RESTART = 19713;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    PORT_RESTART = await pickPort();
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts(PORT_RESTART);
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

test.describe('Epoch 2 Wave 12: APP_STORAGE restart persistence and revokeRelease durability E2E', () => {
  test('per-user APP_STORAGE state and revokeRelease survive server restarts with zero cross-user leakage', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w12-restart-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const storePath = join(scratch, 'store.sqlite');

    const handle1 = await startScopedHostLifecycleServer({
      port: PORT_RESTART,
      workDir,
      dbPath,
      storePath,
    });
    const ctx1Alice = await browser.newContext();
    const ctx1Bob = await browser.newContext();
    try {
      await ctx1Alice.addCookies([
        { name: 'aiapp_session', value: handle1.aliceToken, url: handle1.url },
      ]);
      await ctx1Bob.addCookies([
        { name: 'aiapp_session', value: handle1.bobToken, url: handle1.url },
      ]);

      const pageAlice = await ctx1Alice.newPage();
      const pageBob = await ctx1Bob.newPage();
      await pageAlice.goto(handle1.url, { waitUntil: 'networkidle' });
      await pageBob.goto(handle1.url, { waitUntil: 'networkidle' });

      const disablePromise = pageAlice.waitForResponse(
        (res) =>
          res.url() === `${handle1.url}/host/setGroupEnabled` &&
          res.request().method() === 'POST',
      );
      await pageAlice.click('[data-testid="toggle-disable"]');
      const disableResp = await disablePromise;
      expect(disableResp.status()).toBe(200);
      expect(parseJsonRecord(await disableResp.text(), 'disable').persisted).toBe(true);

      const bobRunPromise = pageBob.waitForResponse(
        (res) =>
          res.url() === `${handle1.url}/host/runFormatPack` &&
          res.request().method() === 'POST',
      );
      await pageBob.click('[data-testid="run-format-pack"]');
      const bobRunResp = await bobRunPromise;
      expect(bobRunResp.status()).toBe(200);
      expect(parseJsonRecord(await bobRunResp.text(), 'bob run1').executed).toBe(true);
    } finally {
      await ctx1Bob.close();
      await ctx1Alice.close();
      await handle1.cleanup();
      await expectPortBindable(PORT_RESTART);
    }

    const handle2 = await startScopedHostLifecycleServer({
      port: PORT_RESTART,
      workDir,
      dbPath,
      storePath,
    });
    const ctx2Alice = await browser.newContext();
    const ctx2Bob = await browser.newContext();
    let appId = handle2.appId;
    let environment = handle2.environment;
    let releaseId = handle2.releaseId;
    try {
      await ctx2Alice.addCookies([
        { name: 'aiapp_session', value: handle2.aliceToken, url: handle2.url },
      ]);
      await ctx2Bob.addCookies([
        { name: 'aiapp_session', value: handle2.bobToken, url: handle2.url },
      ]);

      const page2Alice = await ctx2Alice.newPage();
      const page2Bob = await ctx2Bob.newPage();
      await page2Alice.goto(handle2.url, { waitUntil: 'networkidle' });
      await page2Bob.goto(handle2.url, { waitUntil: 'networkidle' });

      const aliceBlockedPromise = page2Alice.waitForResponse(
        (res) =>
          res.url() === `${handle2.url}/host/runFormatPack` &&
          res.request().method() === 'POST',
      );
      await page2Alice.click('[data-testid="run-format-pack"]');
      const aliceBlockedResp = await aliceBlockedPromise;
      expect(parseJsonRecord(await aliceBlockedResp.text(), 'alice persisted disabled').code).toBe(
        'contribution_group_not_mounted',
      );

      const bobRun2Promise = page2Bob.waitForResponse(
        (res) =>
          res.url() === `${handle2.url}/host/runFormatPack` &&
          res.request().method() === 'POST',
      );
      await page2Bob.click('[data-testid="run-format-pack"]');
      const bobRun2Resp = await bobRun2Promise;
      expect(bobRun2Resp.status()).toBe(200);
      expect(parseJsonRecord(await bobRun2Resp.text(), 'bob run2').executed).toBe(true);

      revokeRelease({ dbPath, appId, environment, releaseId });
    } finally {
      await ctx2Bob.close();
      await ctx2Alice.close();
      await handle2.cleanup();
      await expectPortBindable(PORT_RESTART);
    }

    let server3: DevServer | undefined;
    try {
      server3 = await startDevServer({
        dbPath,
        workDir,
        port: PORT_RESTART,
      });

      const pageResp = await fetch(`${server3.origin}/`);
      expect(pageResp.status).toBe(410);

      const hostResp = await fetch(`${server3.origin}/host/runFormatPack`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'after-revoke', mode: 'slug' }),
      });
      expect(hostResp.status).toBe(410);
    } finally {
      if (server3) {
        await server3.close();
      }
      await expectPortBindable(PORT_RESTART);
    }
  });
});
