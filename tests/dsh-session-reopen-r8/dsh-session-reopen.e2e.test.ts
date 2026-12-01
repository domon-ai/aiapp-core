/**
 * A05-a56-e2e: Real Chromium Playwright E2E acceptance for DSH Official Composer
 * Session Reopen (`examples/dsh-official-composer/session-reopen`).
 *
 * Strict constraints:
 * - Zero `waitForTimeout` / `sleep`.
 * - Real Playwright locators/events, real keyboard (`Shift+Enter`), real server stats.
 * - No hardcoded secrets; uses per-run ephemeral `syntheticAuthSecret` from `startSessionReopenServer`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, type Page } from '@playwright/test';

import {
  startSessionReopenServer,
  type SessionReopenServerHandle,
} from '../../examples/dsh-official-composer/session-reopen/demo/dev.js';
import { mintSyntheticSessionToken } from '../../src/runtime/identity.js';
import { fetchStatsJson } from '../helpers/statsHttp.js';

const EXPECTED_KERNEL_TAG = 'dsh-v0.2.2-rc.4';
const EDITOR_INPUT_SELECTOR =
  '[data-composer-layer="official-dsh-editor"] [data-composer-input][contenteditable="true"]';

async function typeMultilineChinese(page: Page, lines: string[]): Promise<void> {
  const editorInput = page.locator(EDITOR_INPUT_SELECTOR);
  await expect(editorInput).toBeVisible();
  await editorInput.click();
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) {
      await page.keyboard.press('Shift+Enter');
    }
    await page.keyboard.type(lines[i]!);
  }
}

async function readEditorPlainText(page: Page): Promise<string> {
  return page.locator(EDITOR_INPUT_SELECTOR).evaluate((el) => {
    interface DomNodeLike {
      nodeType: number;
      textContent: string | null;
      tagName?: string;
      childNodes: ArrayLike<DomNodeLike>;
    }
    const readNodeText = (node: DomNodeLike): string => {
      if (node.nodeType === 3) {
        return node.textContent ?? '';
      }
      if (node.nodeType === 1) {
        if (node.tagName === 'BR') {
          return '\n';
        }
        return Array.from(node.childNodes).map(readNodeText).join('');
      }
      return '';
    };
    const root = el as unknown as DomNodeLike & {
      querySelectorAll: (selector: string) => ArrayLike<DomNodeLike>;
    };
    const paragraphs = Array.from(root.querySelectorAll('p'));
    if (paragraphs.length > 0) {
      return paragraphs.map(readNodeText).join('\n');
    }
    return readNodeText(root);
  });
}

test.describe('DSH Official Composer Session Reopen (A05)', () => {
  test('1. Public boundary, cold-open 0-dispatch, and unauthenticated host rejection', async ({
    page,
    request,
  }) => {
    const srv = await startSessionReopenServer({ port: 0 });
    try {
      const secretMarker = 'PRIVATE_SESSION_CANARY_DO_NOT_LEAK';

      // Verify GET / public shell & #aiapp-views contain zero private session messages.
      const homeRes = await request.get(`${srv.url}/`);
      expect(homeRes.status()).toBe(200);
      const homeHtml = await homeRes.text();
      expect(homeHtml).toContain('id="aiapp-views"');
      expect(homeHtml).toContain('id="composer-mount"');
      expect(homeHtml).not.toContain(secretMarker);
      expect(homeHtml).not.toContain('synth-user-alpha');

      const viewsMatch =
        /<script\s+id="aiapp-views"\s+type="application\/json">([\s\S]*?)<\/script>/i.exec(
          homeHtml,
        );
      expect(viewsMatch?.[1]).toBeTruthy();
      expect(viewsMatch![1]).not.toContain(secretMarker);

      // Verify GET /sitemap.xml contains zero private session messages.
      const sitemapRes = await request.get(`${srv.url}/sitemap.xml`);
      expect(sitemapRes.status()).toBe(200);
      const sitemapXml = await sitemapRes.text();
      expect(sitemapXml).not.toContain(secretMarker);
      expect(sitemapXml).not.toContain('synth-user-alpha');

      // Cold-open / in real Chromium: zero /host/* requests, hostDispatches === 0, loaderLoads === 0.
      const hostRequests: string[] = [];
      page.on('request', (req) => {
        if (new URL(req.url()).pathname.startsWith('/host/')) {
          hostRequests.push(req.url());
        }
      });

      await page.goto(srv.url);
      await expect(page.locator('[data-auth-state="public-landing"]')).toBeVisible();
      await expect(page.locator('[data-signin-demo-btn]')).toBeVisible();
      expect(hostRequests).toEqual([]);

      const coldStats = await fetchStatsJson(srv.url, request);
      expect(coldStats['hostDispatches']).toBe(0);
      expect(coldStats['hostModuleLoads']).toBe(0);
      expect(coldStats['loaderBinds']).toBe(0);

      // Unauthenticated POST /host/readSessionMessages (with forged headers & body userId).
      const unauthReadRes = await request.post(`${srv.url}/host/readSessionMessages`, {
        headers: {
          'content-type': 'application/json',
          'x-user-id': 'synth-user-alpha',
          'x-aiapp-user': 'synth-user-alpha',
        },
        data: {
          sessionId: 'session-alpha',
          userId: 'synth-user-alpha',
        },
      });
      const unauthReadJson = (await unauthReadRes.json()) as {
        ok?: boolean;
        error?: string;
        code?: string;
      };
      expect(unauthReadJson.ok).toBe(false);
      expect(unauthReadJson.error).toBe('auth_required');
      expect(unauthReadJson.code).toBe('unauthenticated');

      // Unauthenticated POST /host/appendSessionMessage (with forged headers & body userId).
      const unauthAppendRes = await request.post(`${srv.url}/host/appendSessionMessage`, {
        headers: {
          'content-type': 'application/json',
          'x-user-id': 'synth-user-alpha',
          'x-aiapp-user': 'synth-user-alpha',
        },
        data: {
          sessionId: 'session-alpha',
          text: secretMarker,
          userId: 'synth-user-alpha',
        },
      });
      const unauthAppendJson = (await unauthAppendRes.json()) as {
        ok?: boolean;
        error?: string;
        code?: string;
      };
      expect(unauthAppendJson.ok).toBe(false);
      expect(unauthAppendJson.error).toBe('auth_required');
      expect(unauthAppendJson.code).toBe('unauthenticated');

      // Confirm forged unauth append did NOT write anything.
      const alphaToken = mintSyntheticSessionToken(
        { id: 'synth-user-alpha', scopes: ['session:rw'] },
        srv.syntheticAuthSecret,
      );
      const verifyEmptyRes = await request.post(`${srv.url}/host/readSessionMessages`, {
        headers: {
          'content-type': 'application/json',
          cookie: `aiapp_session=${encodeURIComponent(alphaToken)}`,
        },
        data: { sessionId: 'session-alpha' },
      });
      expect(verifyEmptyRes.status()).toBe(200);
      const verifyEmptyJson = (await verifyEmptyRes.json()) as {
        ok: boolean;
        exists: boolean;
        messages: unknown[];
      };
      expect(verifyEmptyJson).toMatchObject({
        ok: true,
        exists: false,
        messages: [],
      });
    } finally {
      await srv.cleanup();
    }
  });

  test('2. Official editor send -> page.reload() -> brand-new BrowserContext reopen (HttpOnly cookie only)', async ({
    page,
    context,
    browser,
  }) => {
    const srv = await startSessionReopenServer({ port: 0 });
    try {
      expect(srv.kernelIdentity).toMatchObject({
        upstreamTag: EXPECTED_KERNEL_TAG,
      });

      const lines = ['第一行：你好，官版会话持久化', '第二行：跨上下文重开验证 🚀'];
      const expectedText = lines.join('\n');

      await page.goto(srv.url);
      await expect(page.locator('[data-auth-state="public-landing"]')).toBeVisible();

      await page.locator('[data-signin-demo-btn]').click();
      const authRoot = page.locator('[data-auth-state="authenticated"]');
      await expect(authRoot).toBeVisible();
      await expect(authRoot).toHaveAttribute('data-active-user-id', 'synth-user-alpha');
      await expect(authRoot).toHaveAttribute('data-active-session-id', 'session-alpha');

      await typeMultilineChinese(page, lines);

      let appendCallCount = 0;
      page.on('request', (req) => {
        if (
          req.method() === 'POST' &&
          new URL(req.url()).pathname === '/host/appendSessionMessage'
        ) {
          appendCallCount += 1;
        }
      });

      await page.locator('[data-composer-submit]').click();
      const receiptEl = page.locator('[data-submit-receipt]');
      await expect(receiptEl).toBeVisible();

      expect(appendCallCount).toBe(1);

      const receipt = JSON.parse((await receiptEl.textContent()) ?? '{}') as {
        ok: boolean;
        hostMode: string;
        plugin: string;
        storageInterface: string;
        userId: string;
        sessionId: string;
        messageId: string;
        seq: number;
        text: string;
      };
      expect(receipt.ok).toBe(true);
      expect(receipt.hostMode).toBe('dsh-plugin');
      expect(receipt.plugin).toBe('dsh-session-reopen-host');
      expect(receipt.storageInterface).toBe('ctx.sessionPersistence -> ctx.storage');
      expect(receipt.userId).toBe('synth-user-alpha');
      expect(receipt.sessionId).toBe('session-alpha');
      expect(receipt.seq).toBe(0);
      expect(receipt.messageId).toMatch(/^msg-/);
      expect(receipt.text).toBe(expectedText);

      // Verify history shows exactly 1 user message and 0 assistant messages.
      const historyItems = page.locator('[data-session-history] [data-message-id]');
      await expect(historyItems).toHaveCount(1);
      await expect(historyItems.first()).toHaveAttribute('data-message-id', receipt.messageId);
      await expect(historyItems.first().locator('[data-message-text]')).toHaveText(expectedText);

      // Zero browser storage used.
      const storageCounts = await page.evaluate(() => {
        const g = globalThis as unknown as {
          localStorage: { length: number };
          sessionStorage: { length: number };
        };
        return {
          local: g.localStorage.length,
          session: g.sessionStorage.length,
        };
      });
      expect(storageCounts).toEqual({ local: 0, session: 0 });

      // Page reload -> reopen via HttpOnly cookie.
      await page.reload();
      await expect(page.locator('[data-auth-state="public-landing"]')).toBeVisible();
      await page.locator('[data-reopen-session-btn]').click();
      await expect(page.locator('[data-auth-state="authenticated"]')).toBeVisible();

      const reloadedItems = page.locator('[data-session-history] [data-message-id]');
      await expect(reloadedItems).toHaveCount(1);
      await expect(reloadedItems.first()).toHaveAttribute('data-message-id', receipt.messageId);
      await expect(reloadedItems.first().locator('[data-message-text]')).toHaveText(expectedText);

      // Brand-new BrowserContext seeded ONLY with HttpOnly aiapp_session cookie.
      const cookies = await context.cookies(srv.url);
      const sessionCookie = cookies.find((c) => c.name === 'aiapp_session');
      expect(sessionCookie, 'Expected HttpOnly aiapp_session cookie').toBeTruthy();
      expect(sessionCookie!.httpOnly).toBe(true);

      const freshContext = await browser.newContext();
      try {
        await freshContext.addCookies([
          {
            name: 'aiapp_session',
            value: sessionCookie!.value,
            url: srv.url,
            httpOnly: true,
            sameSite: 'Lax',
          },
        ]);
        const freshPage = await freshContext.newPage();
        await freshPage.goto(srv.url);
        await expect(freshPage.locator('[data-auth-state="public-landing"]')).toBeVisible();

        const freshStorage = await freshPage.evaluate(() => {
          const g = globalThis as unknown as {
            localStorage: { length: number };
            sessionStorage: { length: number };
          };
          return {
            local: g.localStorage.length,
            session: g.sessionStorage.length,
          };
        });
        expect(freshStorage).toEqual({ local: 0, session: 0 });

        await freshPage.locator('[data-reopen-session-btn]').click();
        await expect(freshPage.locator('[data-auth-state="authenticated"]')).toBeVisible();

        const freshItems = freshPage.locator('[data-session-history] [data-message-id]');
        await expect(freshItems).toHaveCount(1);
        await expect(freshItems.first()).toHaveAttribute('data-message-id', receipt.messageId);
        await expect(freshItems.first().locator('[data-message-text]')).toHaveText(expectedText);
      } finally {
        await freshContext.close();
      }
    } finally {
      await srv.cleanup();
    }
  });

  test('3. Cross-session & cross-user isolation + HTTP 500 failure draft preservation', async ({
    page,
    browser,
  }) => {
    const srv = await startSessionReopenServer({ port: 0 });
    try {
      // Alpha signs in and posts to session-alpha.
      await page.goto(srv.url);
      await page.locator('[data-signin-demo-btn]').click();
      await expect(page.locator('[data-auth-state="authenticated"]')).toBeVisible();

      await typeMultilineChinese(page, ['Alpha 私有消息']);
      await page.locator('[data-composer-submit]').click();
      await expect(page.locator('[data-submit-receipt]')).toBeVisible();
      await expect(page.locator('[data-session-history] [data-message-id]')).toHaveCount(1);

      // Same user (synth-user-alpha) opens session-beta -> 0 messages.
      await page.locator('[data-back-to-landing-btn]').click();
      await expect(page.locator('[data-auth-state="public-landing"]')).toBeVisible();
      await page.locator('#session-id-input').fill('session-beta');
      await page.locator('[data-reopen-session-btn]').click();
      const betaSessionRoot = page.locator('[data-auth-state="authenticated"]');
      await expect(betaSessionRoot).toBeVisible();
      await expect(betaSessionRoot).toHaveAttribute('data-active-session-id', 'session-beta');
      await expect(page.locator('[data-session-history] [data-message-id]')).toHaveCount(0);

      // Second synthetic user (synth-user-beta) opens session-alpha -> 0 messages.
      const betaToken = mintSyntheticSessionToken(
        { id: 'synth-user-beta', scopes: ['session:rw'] },
        srv.syntheticAuthSecret,
      );
      const betaContext = await browser.newContext();
      try {
        await betaContext.addCookies([
          {
            name: 'aiapp_session',
            value: betaToken,
            url: srv.url,
            httpOnly: true,
            sameSite: 'Lax',
          },
        ]);
        const betaPage = await betaContext.newPage();
        await betaPage.goto(srv.url);
        await expect(betaPage.locator('[data-auth-state="public-landing"]')).toBeVisible();
        await betaPage.locator('[data-reopen-session-btn]').click();

        const betaAuthRoot = betaPage.locator('[data-auth-state="authenticated"]');
        await expect(betaAuthRoot).toBeVisible();
        await expect(betaAuthRoot).toHaveAttribute('data-active-user-id', 'synth-user-beta');
        await expect(betaAuthRoot).toHaveAttribute('data-active-session-id', 'session-alpha');
        await expect(betaPage.locator('[data-session-history] [data-message-id]')).toHaveCount(0);

        // Simulate HTTP 500 on POST /host/appendSessionMessage -> draft preserved & error visible.
        await betaPage.route('**/host/appendSessionMessage', async (route) => {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: false,
              error: 'simulated_storage_500',
              code: 'storage_error',
            }),
          });
        });

        const draftLines = ['失败保留草稿第一行', '失败保留草稿第二行'];
        const expectedDraft = draftLines.join('\n');
        await typeMultilineChinese(betaPage, draftLines);
        await betaPage.locator('[data-composer-submit]').click();

        const errorBox = betaPage.locator('[data-composer-error]');
        await expect(errorBox).toBeVisible();
        await expect(errorBox).toContainText('simulated_storage_500');

        const preservedDraft = await readEditorPlainText(betaPage);
        expect(preservedDraft).toBe(expectedDraft);
      } finally {
        await betaContext.close();
      }
    } finally {
      await srv.cleanup();
    }
  });

  test('4. Honest durability boundary probe: real server/workerd restart loses isolate-scoped memory', async ({
    page,
    request,
  }) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'aiapp-a05-restart-probe-'));
    const dbPath = join(tempRoot, 'db.sqlite');
    const workDir = join(tempRoot, 'work');
    let srv1: SessionReopenServerHandle | undefined;
    let srv2: SessionReopenServerHandle | undefined;

    try {
      srv1 = await startSessionReopenServer({ port: 0, dbPath, workDir });
      const { port, syntheticAuthSecret } = srv1;

      await page.goto(srv1.url);
      await page.locator('[data-signin-demo-btn]').click();
      await expect(page.locator('[data-auth-state="authenticated"]')).toBeVisible();

      await typeMultilineChinese(page, ['重启边界探测消息']);
      await page.locator('[data-composer-submit]').click();
      await expect(page.locator('[data-submit-receipt]')).toBeVisible();

      // Verify readable before restart.
      const alphaToken = mintSyntheticSessionToken(
        { id: 'synth-user-alpha', scopes: ['session:rw'] },
        syntheticAuthSecret,
      );
      const beforeRestartRes = await request.post(`${srv1.url}/host/readSessionMessages`, {
        headers: {
          'content-type': 'application/json',
          cookie: `aiapp_session=${encodeURIComponent(alphaToken)}`,
        },
        data: { sessionId: 'session-alpha' },
      });
      const beforeRestartJson = (await beforeRestartRes.json()) as {
        ok: boolean;
        exists: boolean;
        messages: unknown[];
      };
      expect(beforeRestartJson.ok).toBe(true);
      expect(beforeRestartJson.exists).toBe(true);
      expect(beforeRestartJson.messages).toHaveLength(1);

      // Stop server 1 (disposes LoaderGateway / workerd isolate) while keeping dbPath & workDir.
      await srv1.cleanup();
      srv1 = undefined;

      // Restart server 2 with a fresh LoaderGateway / workerd isolate against same dbPath/workDir/secret.
      srv2 = await startSessionReopenServer({
        port,
        dbPath,
        workDir,
        syntheticAuthSecret,
      });

      const afterRestartRes = await request.post(`${srv2.url}/host/readSessionMessages`, {
        headers: {
          'content-type': 'application/json',
          cookie: `aiapp_session=${encodeURIComponent(alphaToken)}`,
        },
        data: { sessionId: 'session-alpha' },
      });
      expect(afterRestartRes.status()).toBe(200);
      const afterRestartJson = (await afterRestartRes.json()) as {
        ok: boolean;
        exists: boolean;
        messages: unknown[];
        persistenceScope?: string;
      };

      console.log(
        '[A05 durability boundary probe]',
        JSON.stringify({
          beforeRestartCount: beforeRestartJson.messages.length,
          afterRestartExists: afterRestartJson.exists,
          afterRestartCount: afterRestartJson.messages.length,
          persistenceScope: afterRestartJson.persistenceScope,
          reason: 'workerCode.env = {} has no durable app storage binding in LoaderGateway',
        }),
      );

      expect(afterRestartJson).toMatchObject({
        ok: true,
        exists: false,
        messages: [],
      });
    } finally {
      if (srv1 !== undefined) {
        await srv1.cleanup();
      }
      if (srv2 !== undefined) {
        await srv2.cleanup();
      }
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
