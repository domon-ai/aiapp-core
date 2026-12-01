import { expect, test, type Page, type Response } from '@playwright/test';

import {
  startScopedHostLifecycleServer,
  type ScopedHostLifecycleServerHandle,
} from '../../examples/scoped-host-lifecycle/demo/dev.js';
import type { LoaderAuditBoundaryEvent } from '../../src/runtime/loader/index.js';

type HostJson = Record<string, unknown>;

async function clickHostButtonAndReadJson(
  page: Page,
  buttonTestId: string,
  expectedService: string,
): Promise<{ status: number; json: HostJson }> {
  const responsePromise: Promise<Response> = page.waitForResponse(
    (res) =>
      res.url().endsWith(`/host/${expectedService}`) &&
      res.request().method() === 'POST',
  );
  await page.getByTestId(buttonTestId).click();
  const response = await responsePromise;
  const status = response.status();
  const json = (await response.json()) as HostJson;

  // Wait for UI action-output to reflect the JSON response from client.ts
  await expect(page.getByTestId('action-output')).toContainText(
    typeof json.code === 'string'
      ? json.code
      : typeof json.operation === 'string'
        ? json.operation
        : `"ok": ${String(json.ok)}`,
  );

  return { status, json };
}

async function openAuthenticatedShell(
  page: Page,
  url: string,
  token: string,
): Promise<void> {
  await page.context().addCookies([
    {
      name: 'aiapp_session',
      value: encodeURIComponent(token),
      url,
    },
  ]);
  await page.goto(url, { waitUntil: 'networkidle' });
  await expect(page.locator('#scoped-host-shell')).toBeVisible();
}

test.describe('Scoped host lifecycle behavior (R11)', () => {
  test('cold open renders readable #scoped-host-shell with zero /host/* requests', async ({
    browser,
  }) => {
    const loaderEvents: LoaderAuditBoundaryEvent[] = [];
    const handle: ScopedHostLifecycleServerHandle =
      await startScopedHostLifecycleServer({
        onBeforeLoaderGet: (event) => {
          loaderEvents.push(event);
        },
      });

    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const hostRequests: string[] = [];
      page.on('request', (req) => {
        if (new URL(req.url()).pathname.startsWith('/host/')) {
          hostRequests.push(`${req.method()} ${req.url()}`);
        }
      });

      await page.goto(handle.url, { waitUntil: 'networkidle' });

      const shell = page.locator('#scoped-host-shell');
      await expect(shell).toBeVisible();
      await expect(shell).toContainText('Scoped Host Lifecycle');
      await expect(page.getByTestId('group-status')).toHaveText('未查询（按需读取）');
      await expect(page.getByTestId('action-output')).toHaveText('尚未执行任何请求。');

      expect(hostRequests).toEqual([]);
      expect(loaderEvents).toEqual([]);
      const stats = handle.server.stats();
      expect(stats.hostModuleLoads).toBe(0);
      expect(stats.hostDispatches).toBe(0);
    } finally {
      await context.close();
      await handle.cleanup();
    }
  });

  test('Alice & Bob share same releaseId, hostKey, and worker while group selection is scoped per user', async ({
    browser,
  }) => {
    const loaderEvents: LoaderAuditBoundaryEvent[] = [];
    const handle = await startScopedHostLifecycleServer({
      onBeforeLoaderGet: (event) => {
        loaderEvents.push(event);
      },
    });

    const aliceContext = await browser.newContext();
    const bobContext = await browser.newContext();
    try {
      const alicePage = await aliceContext.newPage();
      const bobPage = await bobContext.newPage();

      await openAuthenticatedShell(alicePage, handle.url, handle.aliceToken);
      await openAuthenticatedShell(bobPage, handle.url, handle.bobToken);

      // 1. Initially both Alice & Bob can execute runFormatPack, normalizeOnly, and countText
      for (const [userId, page] of [
        ['alice', alicePage],
        ['bob', bobPage],
      ] as const) {
        const formatRes = await clickHostButtonAndReadJson(
          page,
          'run-format-pack',
          'runFormatPack',
        );
        expect(formatRes.status).toBe(200);
        expect(formatRes.json).toMatchObject({
          ok: true,
          executed: true,
          operation: 'runFormatPack',
          userId,
          lifecycle: {
            mountedPlugins: ['format-normalizer', 'format-styler'],
            missingServices: [],
          },
        });
        const formatLifecycle = formatRes.json.lifecycle as { disposedPlugins: string[] };
        expect(formatLifecycle.disposedPlugins).toEqual(
          expect.arrayContaining(['format-normalizer', 'format-styler']),
        );

        const normRes = await clickHostButtonAndReadJson(
          page,
          'run-normalize-only',
          'normalizeOnly',
        );
        expect(normRes.status).toBe(200);
        expect(normRes.json).toMatchObject({
          ok: true,
          executed: true,
          operation: 'normalizeOnly',
          userId,
          lifecycle: {
            mountedPlugins: ['format-normalizer', 'format-styler'],
            missingServices: [],
          },
        });

        const countRes = await clickHostButtonAndReadJson(
          page,
          'run-count-text',
          'countText',
        );
        expect(countRes.status).toBe(200);
        expect(countRes.json).toMatchObject({
          ok: true,
          operation: 'countText',
          userId,
          independentMounted: true,
        });
      }

      expect(loaderEvents.length).toBeGreaterThan(0);
      const uniqueHostKeys = new Set(loaderEvents.map((e) => e.hostKey));
      expect(uniqueHostKeys.size).toBe(1);
      const initialHostKey = [...uniqueHostKeys][0]!;
      const initialReleaseId = handle.releaseId;
      const statsAfterInitial = handle.server.stats();
      expect(statsAfterInitial.hostModuleLoads).toBe(1);
      expect(statsAfterInitial.codeFetches).toBe(1);

      // 2. Alice disables text-format-pack via browser UI
      const disableRes = await clickHostButtonAndReadJson(
        alicePage,
        'toggle-disable',
        'setGroupEnabled',
      );
      expect(disableRes.status).toBe(200);
      expect(disableRes.json).toMatchObject({
        ok: true,
        persisted: true,
        enabled: false,
        userId: 'alice',
      });
      await expect(alicePage.getByTestId('group-status')).toContainText('enabled: false');
      await expect(alicePage.getByTestId('group-status')).toContainText('persisted: true');

      // 3. Alice's next runFormatPack & normalizeOnly are blocked cleanly
      const aliceBlockedFormat = await clickHostButtonAndReadJson(
        alicePage,
        'run-format-pack',
        'runFormatPack',
      );
      expect(aliceBlockedFormat.json).toMatchObject({
        ok: false,
        executed: false,
        code: 'contribution_group_not_mounted',
        userId: 'alice',
        lifecycle: {
          mountedPlugins: [],
          missingServices: ['textNormalizer', 'textStyler'],
        },
      });

      const aliceBlockedNorm = await clickHostButtonAndReadJson(
        alicePage,
        'run-normalize-only',
        'normalizeOnly',
      );
      expect(aliceBlockedNorm.json).toMatchObject({
        ok: false,
        executed: false,
        code: 'contribution_group_not_mounted',
        userId: 'alice',
        lifecycle: {
          mountedPlugins: [],
          missingServices: ['textNormalizer', 'textStyler'],
        },
      });

      // 4. Alice's independent countText STILL succeeds
      const aliceCountWhileDisabled = await clickHostButtonAndReadJson(
        alicePage,
        'run-count-text',
        'countText',
      );
      expect(aliceCountWhileDisabled.status).toBe(200);
      expect(aliceCountWhileDisabled.json).toMatchObject({
        ok: true,
        userId: 'alice',
        independentMounted: true,
      });

      // 5. Bob on the exact same releaseId & hostKey STILL succeeds
      const bobFormatWhileAliceDisabled = await clickHostButtonAndReadJson(
        bobPage,
        'run-format-pack',
        'runFormatPack',
      );
      expect(bobFormatWhileAliceDisabled.status).toBe(200);
      expect(bobFormatWhileAliceDisabled.json).toMatchObject({
        ok: true,
        executed: true,
        userId: 'bob',
        lifecycle: {
          mountedPlugins: ['format-normalizer', 'format-styler'],
          missingServices: [],
        },
      });

      const bobNormWhileAliceDisabled = await clickHostButtonAndReadJson(
        bobPage,
        'run-normalize-only',
        'normalizeOnly',
      );
      expect(bobNormWhileAliceDisabled.status).toBe(200);
      expect(bobNormWhileAliceDisabled.json).toMatchObject({
        ok: true,
        executed: true,
        userId: 'bob',
        lifecycle: {
          mountedPlugins: ['format-normalizer', 'format-styler'],
          missingServices: [],
        },
      });

      // 6. Spoofing check: Alice sending { userId: 'bob', text: 'spoof' } still resolves as alice and is blocked
      const spoofRes = await aliceContext.request.post(`${handle.url}/host/runFormatPack`, {
        headers: {
          'content-type': 'application/json',
          'x-aiapp-page-release': handle.releaseId,
          'x-aiapp-host-interface': '1',
        },
        data: { userId: 'bob', text: 'spoof' },
      });
      const spoofJson = (await spoofRes.json()) as HostJson;
      expect(spoofJson).toMatchObject({
        ok: false,
        executed: false,
        code: 'contribution_group_not_mounted',
        userId: 'alice',
      });

      // 7. Repeated disable by Alice is idempotent; releaseId, hostKey, and shared worker do not change/restart
      const repeatDisableRes = await clickHostButtonAndReadJson(
        alicePage,
        'toggle-disable',
        'setGroupEnabled',
      );
      expect(repeatDisableRes.status).toBe(200);
      expect(repeatDisableRes.json).toMatchObject({
        ok: true,
        persisted: true,
        enabled: false,
        userId: 'alice',
      });

      expect(handle.releaseId).toBe(initialReleaseId);
      expect([...new Set(loaderEvents.map((e) => e.hostKey))]).toEqual([initialHostKey]);
      const statsBeforeReEnable = handle.server.stats();
      expect(statsBeforeReEnable.hostModuleLoads).toBe(1);
      expect(statsBeforeReEnable.codeFetches).toBe(1);

      // 8. Alice re-enables via browser UI -> next runFormatPack mounts both plugins again
      const enableRes = await clickHostButtonAndReadJson(
        alicePage,
        'toggle-enable',
        'setGroupEnabled',
      );
      expect(enableRes.status).toBe(200);
      expect(enableRes.json).toMatchObject({
        ok: true,
        persisted: true,
        enabled: true,
        userId: 'alice',
      });
      await expect(alicePage.getByTestId('group-status')).toContainText('enabled: true');
      await expect(alicePage.getByTestId('group-status')).toContainText('persisted: true');

      const aliceReEnabledFormat = await clickHostButtonAndReadJson(
        alicePage,
        'run-format-pack',
        'runFormatPack',
      );
      expect(aliceReEnabledFormat.status).toBe(200);
      expect(aliceReEnabledFormat.json).toMatchObject({
        ok: true,
        executed: true,
        userId: 'alice',
        lifecycle: {
          mountedPlugins: ['format-normalizer', 'format-styler'],
          missingServices: [],
        },
      });

      // Shared worker still not restarted across the entire lifecycle
      const finalStats = handle.server.stats();
      expect(finalStats.hostModuleLoads).toBe(1);
      expect(finalStats.codeFetches).toBe(1);
      expect([...new Set(loaderEvents.map((e) => e.hostKey))]).toEqual([initialHostKey]);
    } finally {
      await aliceContext.close();
      await bobContext.close();
      await handle.cleanup();
    }
  });

  test('noStorageBinding: true returns storage_unconfigured and UI never claims saved', async ({
    browser,
  }) => {
    const handle = await startScopedHostLifecycleServer({
      noStorageBinding: true,
    });

    const aliceContext = await browser.newContext();
    try {
      const alicePage = await aliceContext.newPage();
      await openAuthenticatedShell(alicePage, handle.url, handle.aliceToken);

      const res = await clickHostButtonAndReadJson(
        alicePage,
        'toggle-disable',
        'setGroupEnabled',
      );
      expect(res.json).toMatchObject({
        ok: false,
        persisted: false,
        code: 'storage_unconfigured',
      });

      const statusText = await alicePage.getByTestId('group-status').textContent();
      expect(statusText).toContain('保存失败');
      expect(statusText).toContain('storage_unconfigured');
      expect(statusText).not.toContain('persisted: true');
      expect(statusText).not.toContain('已禁用并持久化');
    } finally {
      await aliceContext.close();
      await handle.cleanup();
    }
  });
});
