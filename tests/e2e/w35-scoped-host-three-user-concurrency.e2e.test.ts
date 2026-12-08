import { expect, test } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startScopedHostLifecycleServer } from '../../examples/scoped-host-lifecycle/demo/dev.js';
import { mintSyntheticSessionToken } from '../../src/runtime/identity.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

let PORT_THREE_USER = 19716;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    PORT_THREE_USER = await pickPort();
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts(PORT_THREE_USER);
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

test.describe('Epoch 2 Wave 21: three-user concurrent scoped-host isolation and restart persistence E2E', () => {
  test('Alice, Bob, and Carol concur across isolated Chromium contexts, reject forged userId, and persist state across restart', async ({
    browser,
  }) => {
    const scratch = createScratchDir('ep2-w21-three-user-');
    const workDir = join(scratch, 'work');
    const dbPath = join(scratch, 'catalog.sqlite');
    const storePath = join(scratch, 'store.sqlite');
    const secret = randomBytes(32).toString('hex');

    const carolToken = mintSyntheticSessionToken(
      { id: 'carol', scopes: ['session:rw'] },
      secret,
    );

    const handle1 = await startScopedHostLifecycleServer({
      port: PORT_THREE_USER,
      workDir,
      dbPath,
      storePath,
      syntheticAuthSecret: secret,
    });
    const ctxAlice = await browser.newContext();
    const ctxBob = await browser.newContext();
    const ctxCarol = await browser.newContext();
    try {
      await ctxAlice.addCookies([
        { name: 'aiapp_session', value: handle1.aliceToken, url: handle1.url },
      ]);
      await ctxBob.addCookies([
        { name: 'aiapp_session', value: handle1.bobToken, url: handle1.url },
      ]);
      await ctxCarol.addCookies([
        { name: 'aiapp_session', value: carolToken, url: handle1.url },
      ]);

      const pageAlice = await ctxAlice.newPage();
      const pageBob = await ctxBob.newPage();
      const pageCarol = await ctxCarol.newPage();
      await Promise.all([
        pageAlice.goto(handle1.url, { waitUntil: 'networkidle' }),
        pageBob.goto(handle1.url, { waitUntil: 'networkidle' }),
        pageCarol.goto(handle1.url, { waitUntil: 'networkidle' }),
      ]);

      const [aliceDisableResp, bobEnableResp, carolDisableResp] = await Promise.all([
        (async () => {
          const p = pageAlice.waitForResponse(
            (res) =>
              res.url() === `${handle1.url}/host/setGroupEnabled` &&
              res.request().method() === 'POST',
          );
          await pageAlice.click('[data-testid="toggle-disable"]');
          return p;
        })(),
        (async () => {
          const p = pageBob.waitForResponse(
            (res) =>
              res.url() === `${handle1.url}/host/setGroupEnabled` &&
              res.request().method() === 'POST',
          );
          await pageBob.click('[data-testid="toggle-enable"]');
          return p;
        })(),
        (async () => {
          const p = pageCarol.waitForResponse(
            (res) =>
              res.url() === `${handle1.url}/host/setGroupEnabled` &&
              res.request().method() === 'POST',
          );
          await pageCarol.click('[data-testid="toggle-disable"]');
          return p;
        })(),
      ]);

      expect(aliceDisableResp.status()).toBe(200);
      expect(bobEnableResp.status()).toBe(200);
      expect(carolDisableResp.status()).toBe(200);

      const [aliceRun, bobRun, carolRun] = await Promise.all([
        (async () => {
          const p = pageAlice.waitForResponse(
            (res) =>
              res.url() === `${handle1.url}/host/runFormatPack` &&
              res.request().method() === 'POST',
          );
          await pageAlice.click('[data-testid="run-format-pack"]');
          return p;
        })(),
        (async () => {
          const p = pageBob.waitForResponse(
            (res) =>
              res.url() === `${handle1.url}/host/runFormatPack` &&
              res.request().method() === 'POST',
          );
          await pageBob.click('[data-testid="run-format-pack"]');
          return p;
        })(),
        (async () => {
          const p = pageCarol.waitForResponse(
            (res) =>
              res.url() === `${handle1.url}/host/runFormatPack` &&
              res.request().method() === 'POST',
          );
          await pageCarol.click('[data-testid="run-format-pack"]');
          return p;
        })(),
      ]);

      expect(parseJsonRecord(await aliceRun.text(), 'alice run').code).toBe(
        'contribution_group_not_mounted',
      );
      expect(parseJsonRecord(await bobRun.text(), 'bob run').executed).toBe(true);
      expect(parseJsonRecord(await carolRun.text(), 'carol run').code).toBe(
        'contribution_group_not_mounted',
      );

      const forgedAttempt = await fetch(`${handle1.url}/host/setGroupEnabled`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: 'aiapp_session=forged.signature.value',
          'x-aiapp-user-id': 'bob',
        },
        body: JSON.stringify({ groupId: 'text-format-pack', enabled: false }),
      });
      const forgedBody = parseJsonRecord(await forgedAttempt.text(), 'forged attempt');
      expect(forgedBody.ok).toBe(false);
      expect(forgedBody.persisted).toBe(false);
    } finally {
      await ctxCarol.close();
      await ctxBob.close();
      await ctxAlice.close();
      await handle1.cleanup();
      await expectPortBindable(PORT_THREE_USER);
    }

    const handle2 = await startScopedHostLifecycleServer({
      port: PORT_THREE_USER,
      workDir,
      dbPath,
      storePath,
      syntheticAuthSecret: secret,
    });
    try {
      const checkUser = async (token: string, label: string): Promise<Record<string, unknown>> => {
        const res = await fetch(`${handle2.url}/host/runFormatPack`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: `aiapp_session=${token}`,
          },
          body: JSON.stringify({ text: 'after-restart', mode: 'slug' }),
        });
        expect(res.status).toBe(200);
        return parseJsonRecord(await res.text(), label);
      };

      const [aliceAfter, bobAfter, carolAfter] = await Promise.all([
        checkUser(handle2.aliceToken, 'alice after restart'),
        checkUser(handle2.bobToken, 'bob after restart'),
        checkUser(carolToken, 'carol after restart'),
      ]);
      expect(aliceAfter.code).toBe('contribution_group_not_mounted');
      expect(bobAfter.executed).toBe(true);
      expect(carolAfter.code).toBe('contribution_group_not_mounted');
    } finally {
      await handle2.cleanup();
      await expectPortBindable(PORT_THREE_USER);
    }
  });
});
