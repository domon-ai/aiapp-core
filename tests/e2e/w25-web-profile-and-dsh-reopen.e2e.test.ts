import { expect, test, type Route } from '@playwright/test';

import {
  startSessionReopenServer,
  type SessionReopenServerHandle,
} from '../../examples/dsh-official-composer/session-reopen/demo/dev.js';
import {
  launchStandardWebProfileConsumer,
  type LaunchedStandardConsumer,
} from '../../examples/official-web-profile/standard-consumer/entry.js';
import {
  performOrdinaryUserRecoveryFromVisiblePage,
  verifyRealEditorMountedAndEditable,
} from '../web-profile-retry-r10/helpers.js';
import { expectPortBindable, parseConfiguredPortBand, pickPort, releasePorts } from '../helpers/pickPort.js';

let PORT_WEB_PROFILE = 19718;
let PORT_DSH_REOPEN = 19719;

test.beforeAll(async () => {
  if (parseConfiguredPortBand()) {
    const picked = new Set<number>();
    PORT_WEB_PROFILE = await pickPort({ exclude: picked });
    picked.add(PORT_WEB_PROFILE);
    PORT_DSH_REOPEN = await pickPort({ exclude: picked });
    picked.add(PORT_DSH_REOPEN);
  }
});

test.afterAll(() => {
  if (parseConfiguredPortBand()) {
    releasePorts([PORT_WEB_PROFILE, PORT_DSH_REOPEN]);
  }
});

const EDITOR_INPUT_SELECTOR =
  '[data-composer-layer="official-dsh-editor"] [data-composer-input][contenteditable="true"]';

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

test.describe('Epoch 2 Wave 11: web-profile retry recovery and DSH session-reopen E2E', () => {
  test('1. web-profile: transient view load failure surfaces diagnostic and recovers via visible retry', async ({
    browser,
  }) => {
    let handle: LaunchedStandardConsumer | undefined;
    const context = await browser.newContext();
    try {
      handle = await launchStandardWebProfileConsumer({ port: PORT_WEB_PROFILE });
      const targetPath = handle.defaultViewAssetPath ?? handle.clientAssetPath;
      expect(typeof targetPath).toBe('string');
      const targetPattern = `**${targetPath}*`;

      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      let abortedOnce = false;
      let markAborted!: () => void;
      const abortedPromise = new Promise<void>((resolve) => {
        markAborted = resolve;
      });

      await page.route(targetPattern, async (route: Route) => {
        if (!abortedOnce) {
          abortedOnce = true;
          markAborted();
          await route.abort('failed');
          return;
        }
        await route.continue();
      });

      const resp = await page.goto(handle.origin, { waitUntil: 'domcontentloaded' });
      expect(resp?.status()).toBe(200);
      expect(resp?.headers()['x-aiapp-release']).toBe(handle.releaseId);

      await abortedPromise;
      await expect(
        page.locator('#shell-error, [role="alert"], [data-shell-error]').first(),
      ).toBeVisible();

      const statsBeforeRetry = await fetch(`${handle.origin}/_aiapp/stats`);
      expect(statsBeforeRetry.status).toBe(200);
      const statsBody = parseJsonRecord(await statsBeforeRetry.text(), 'stats before retry');
      expect(statsBody.hostDispatches).toBe(0);

      await page.unroute(targetPattern);
      await performOrdinaryUserRecoveryFromVisiblePage(page, `w25-abort(${targetPath})`);
      await verifyRealEditorMountedAndEditable(page);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
      if (handle) {
        await handle.close();
      }
      await expectPortBindable(PORT_WEB_PROFILE);
    }
  });

  test('2. DSH session-reopen: deterministic state recovery across reopen and unauthenticated host refusal', async ({
    browser,
  }) => {
    let srv: SessionReopenServerHandle | undefined;
    const context = await browser.newContext();
    try {
      srv = await startSessionReopenServer({ port: PORT_DSH_REOPEN });

      const homeResp = await fetch(`${srv.url}/`);
      expect(homeResp.status).toBe(200);
      expect(homeResp.headers.get('x-aiapp-release')).toBe(srv.releaseId);

      const anonHostResp = await fetch(`${srv.url}/host/readSessionMessages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'session-alpha' }),
      });
      const anonBody = parseJsonRecord(await anonHostResp.text(), 'anon readSessionMessages');
      expect(anonBody.ok).toBe(false);
      expect(anonBody.error).toBe('auth_required');
      expect(anonBody.code).toBe('unauthenticated');

      const page1 = await context.newPage();
      await page1.goto(srv.url, { waitUntil: 'networkidle' });
      await expect(page1.locator('[data-auth-state="public-landing"]')).toBeVisible();
      await page1.locator('[data-signin-demo-btn]').click();
      await expect(page1.locator('[data-auth-state="authenticated"]')).toBeVisible();

      const editor1 = page1.locator(EDITOR_INPUT_SELECTOR);
      await expect(editor1).toBeVisible();

      const uniqueMessage = 'ep2-w11-dsh-reopen-message';
      await editor1.click();
      await page1.keyboard.type(uniqueMessage);
      const appendPromise = page1.waitForResponse(
        (res) =>
          res.url() === `${srv?.url}/host/appendSessionMessage` &&
          res.request().method() === 'POST',
      );
      await page1.keyboard.press('Enter');
      const appendResp = await appendPromise;
      expect(appendResp.status()).toBe(200);
      await expect(page1.locator('body')).toContainText(uniqueMessage);
      await page1.close();

      const page2 = await context.newPage();
      await page2.goto(srv.url, { waitUntil: 'networkidle' });
      const reopenBtn = page2.locator('button:has-text("用当前会话授权打开历史")');
      if ((await reopenBtn.count()) > 0) {
        await reopenBtn.click();
      }
      await expect(page2.locator(EDITOR_INPUT_SELECTOR)).toBeVisible();
      await expect(page2.locator('body')).toContainText(uniqueMessage);
    } finally {
      await context.close();
      if (srv) {
        await srv.cleanup();
      }
      await expectPortBindable(PORT_DSH_REOPEN);
    }
  });
});
