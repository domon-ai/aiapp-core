/**
 * R10 published-guide full lifecycle E2E test:
 *
 * 1. Publish provider's `kind: 'public-detail'` `guide` export into an isolated
 *    temp SQLite catalog + artifact dir (`publishExport`).
 * 2. Physically delete the provider plugin source directory.
 * 3. Build (`buildApp`), register (`initHello`), and activate
 *    (`prepareActivation` + `activateRelease`) three apps:
 *    - Provider App serving `/docs/guide`
 *    - Consumer App selecting published `guide` (`asRole: 'public-page'`,
 *      `artifactDigest`) at `/learn/start`
 *    - Independent App (its own shell, does NOT select `guide`)
 * 4. Boot local servers on ephemeral ports and verify in headless Chromium
 *    (including `javaScriptEnabled: false`):
 *    - Distinct per-app `Link: <origin/>; rel="canonical"` /
 *      `<origin/learn/start>; rel="canonical"`
 *    - Exact body A on Consumer `/learn/start`
 *    - 404 on unselected paths (`/docs/guide` on Consumer, `/missing`)
 *    - Zero `<script>` tags, zero `/host/` dispatches (`hostDispatches === 0`)
 * 5. Call `revokePublishedExport` on provider `guide`:
 *    - Verify `initHello` / `prepareActivation` / `activateRelease` (including
 *      rollback to a release depending on revoked `guide`) reject cleanly with
 *      `ContractError`
 *    - Verify the Independent App remains unaffected and readable
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Browser, type BrowserContext } from '@playwright/test';

import { buildApp, buildPackageExport } from '../../src/build/index.js';
import { ContractError, type PublishedExportInput } from '../../src/contracts/index.js';
import {
  activateRelease,
  initHello,
  prepareActivation,
  publishExport,
  readPublishedExport,
  revokePublishedExport,
} from '../../src/control/index.js';
import { launchScenarioServers, type LaunchedServers } from '../helpers/launchScenario.js';
import { expectPortBindable, pickPort } from '../helpers/pickPort.js';

const LINK_CANONICAL_RE = /<([^>]+)>\s*;\s*rel="canonical"/i;

function writeJson(filePath: string, value: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function toPublishedExportInput(
  built: Awaited<ReturnType<typeof buildPackageExport>>,
): PublishedExportInput {
  return {
    sourceKind: 'local',
    packageId: built.packageId,
    version: built.version,
    exportName: built.exportName,
    exportKind: built.exportKind,
    interfaceVersion: built.interfaceVersion,
    artifactDigest: built.artifactDigest,
    mediaType: built.mediaType,
    byteSize: built.byteSize,
    dependencies: built.dependencies,
    bytes: built.bytes,
  };
}

function createShellPlugin(dir: string, id: string, title: string, heading: string): void {
  mkdirSync(dir, { recursive: true });
  writeJson(join(dir, 'plugin.json'), {
    schemaVersion: 1,
    id,
    version: '1.0.0',
    exports: {
      shell: { kind: 'shell', entry: './shell.html' },
    },
  });
  writeFileSync(
    join(dir, 'shell.html'),
    `<!doctype html><html><head><title>${title}</title></head><body><h1>${heading}</h1></body></html>\n`,
    'utf8',
  );
}

function parseCanonicalLink(header: string | undefined): string | undefined {
  if (!header) return undefined;
  return LINK_CANONICAL_RE.exec(header)?.[1];
}

function expectContractErrorSync(fn: () => unknown, pattern: RegExp, label: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught, `${label}: must throw ContractError`).toBeInstanceOf(ContractError);
  expect((caught as Error).message, `${label}: error message`).toMatch(pattern);
}

async function verifyHtmlInChromium(
  browser: Browser,
  url: string,
  expectedHeading: string,
  javaScriptEnabled: boolean,
): Promise<void> {
  let context: BrowserContext | undefined;
  try {
    context = await browser.newContext({ javaScriptEnabled });
    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
    expect(response, `${url} (js=${javaScriptEnabled}) must return a response`).not.toBeNull();
    expect(response!.status()).toBe(200);
    await expect(page.locator('h1')).toHaveText(expectedHeading);
    await expect(page.locator('script')).toHaveCount(0);
  } finally {
    await context?.close().catch(() => {});
  }
}

test.describe('published-guide lifecycle R10', () => {
  test('full cross-app lifecycle: publish, delete provider source, serve 3 apps, and revoke with rollback rejection', async ({
    browser,
    request,
  }) => {
    const portProvider = await pickPort();
    const portConsumer = await pickPort();
    const portIndependent = await pickPort();
    const originProvider = `http://127.0.0.1:${portProvider}`;
    const originConsumer = `http://127.0.0.1:${portConsumer}`;
    const originIndependent = `http://127.0.0.1:${portIndependent}`;

    const rootDir = mkdtempSync(join(tmpdir(), 'aiapp-r10-lifecycle-'));
    const dbPath = join(rootDir, 'catalog.db');
    const workDir = join(rootDir, 'work');
    let launched: LaunchedServers | undefined;

    try {
      // 1. Create shell plugins for all 3 apps and provider's `public-detail` guide plugin.
      const providerShellDir = join(rootDir, 'provider-shell');
      const consumerShellDir = join(rootDir, 'consumer-shell');
      const independentShellDir = join(rootDir, 'independent-shell');
      createShellPlugin(providerShellDir, 'provider-shell', 'Provider Home', 'Provider Shell Home');
      createShellPlugin(consumerShellDir, 'consumer-shell', 'Consumer Home', 'Consumer Shell Home');
      createShellPlugin(
        independentShellDir,
        'independent-shell',
        'Independent Home',
        'Independent Shell Home',
      );

      const providerGuideDir = join(rootDir, 'provider-guide');
      mkdirSync(providerGuideDir, { recursive: true });
      writeJson(join(providerGuideDir, 'plugin.json'), {
        schemaVersion: 1,
        id: 'provider-guide',
        version: '1.0.0',
        exports: {
          guide: { kind: 'public-detail', entry: './guide.html' },
        },
      });
      const guideBodyA =
        '<!doctype html><html><head><title>Published Guide</title></head><body><h1>Published Guide Body A</h1><a href="/">Home</a></body></html>\n';
      writeFileSync(join(providerGuideDir, 'guide.html'), guideBodyA, 'utf8');

      // Build & publish provider's `kind: 'public-detail'` guide export.
      const builtGuide = await buildPackageExport({
        pluginDir: providerGuideDir,
        exportName: 'guide',
        allowedNavigationPaths: ['/', '/docs/guide', '/learn/start'],
      });
      expect(builtGuide.exportKind).toBe('public-detail');
      const expectedGuideBody = builtGuide.bytes.toString('utf8');
      expect(expectedGuideBody).toContain('Published Guide Body A');
      expect(expectedGuideBody).not.toMatch(/<script\b/i);

      await publishExport({
        dbPath,
        workDir,
        item: toPublishedExportInput(builtGuide),
        providerAppId: 'provider-app',
      });

      // Build, register, and activate Provider App before deleting provider source.
      const providerAppJson = join(rootDir, 'provider.app.json');
      writeJson(providerAppJson, {
        schemaVersion: 1,
        id: 'provider-app',
        name: 'Provider App',
        environment: 'local',
        domains: [originProvider],
        plugins: [
          { id: 'provider-shell', version: '1.0.0', exports: ['shell'] },
          { id: 'provider-guide', version: '1.0.0', exports: ['guide'] },
        ],
        publicPages: [{ path: '/docs/guide', exportName: 'guide' }],
      });
      const providerBuild = await buildApp({
        appJsonPath: providerAppJson,
        workDir,
        pluginDirs: {
          'provider-shell': providerShellDir,
          'provider-guide': providerGuideDir,
        },
      });
      initHello({ dbPath, workDir, allowedOrigins: [originProvider] });
      const prepProvider = prepareActivation({
        dbPath,
        workDir,
        appId: 'provider-app',
        environment: 'local',
        targetReleaseId: providerBuild.releaseId,
      });
      activateRelease({
        dbPath,
        workDir,
        appId: 'provider-app',
        environment: 'local',
        targetReleaseId: providerBuild.releaseId,
        expectedReleaseGeneration: prepProvider.expectedReleaseGeneration,
      });

      // 2. Physically delete provider guide plugin source directory.
      rmSync(providerGuideDir, { recursive: true, force: true });
      expect(existsSync(providerGuideDir)).toBe(false);

      // 3. Build, register, and activate Consumer App (v1 with published guide, plus clean v2 for rollback test)
      //    and Independent App (no guide dependency).
      const publishedGuide = await readPublishedExport({
        dbPath,
        workDir,
        packageId: 'provider-guide',
        version: '1.0.0',
        exportName: 'guide',
        expectedDigest: builtGuide.artifactDigest,
      });

      const consumerV1Json = join(rootDir, 'consumer-v1.app.json');
      writeJson(consumerV1Json, {
        schemaVersion: 1,
        id: 'consumer-app',
        name: 'Consumer App',
        environment: 'local',
        domains: [originConsumer],
        plugins: [{ id: 'consumer-shell', version: '1.0.0', exports: ['shell'] }],
        publicPages: [{ path: '/learn/start', exportName: 'guide' }],
        assembledExports: [
          {
            packageId: 'provider-guide',
            version: '1.0.0',
            exportName: 'guide',
            asRole: 'public-page',
            artifactDigest: builtGuide.artifactDigest,
          },
        ],
      });
      const consumerV1Build = await buildApp({
        appJsonPath: consumerV1Json,
        workDir,
        pluginDirs: { 'consumer-shell': consumerShellDir },
        publishedExports: [publishedGuide],
      });
      initHello({ dbPath, workDir, allowedOrigins: [originConsumer] });
      const prepConsumerV1 = prepareActivation({
        dbPath,
        workDir,
        appId: 'consumer-app',
        environment: 'local',
        targetReleaseId: consumerV1Build.releaseId,
      });
      activateRelease({
        dbPath,
        workDir,
        appId: 'consumer-app',
        environment: 'local',
        targetReleaseId: consumerV1Build.releaseId,
        expectedReleaseGeneration: prepConsumerV1.expectedReleaseGeneration,
      });

      // Build and register a clean Consumer v2 (without guide dependency) so we can test rollback to v1 after revocation.
      const consumerV2Json = join(rootDir, 'consumer-v2.app.json');
      writeJson(consumerV2Json, {
        schemaVersion: 1,
        id: 'consumer-app',
        name: 'Consumer App',
        environment: 'local',
        domains: [originConsumer],
        plugins: [{ id: 'consumer-shell', version: '1.0.0', exports: ['shell'] }],
      });
      const consumerV2Build = await buildApp({
        appJsonPath: consumerV2Json,
        workDir,
        pluginDirs: { 'consumer-shell': consumerShellDir },
      });
      initHello({ dbPath, workDir, allowedOrigins: [originConsumer] });

      // Build, register, and activate Independent App.
      const independentJson = join(rootDir, 'independent.app.json');
      writeJson(independentJson, {
        schemaVersion: 1,
        id: 'independent-app',
        name: 'Independent App',
        environment: 'local',
        domains: [originIndependent],
        plugins: [{ id: 'independent-shell', version: '1.0.0', exports: ['shell'] }],
      });
      const independentBuild = await buildApp({
        appJsonPath: independentJson,
        workDir,
        pluginDirs: { 'independent-shell': independentShellDir },
      });
      initHello({ dbPath, workDir, allowedOrigins: [originIndependent] });
      const prepIndependent = prepareActivation({
        dbPath,
        workDir,
        appId: 'independent-app',
        environment: 'local',
        targetReleaseId: independentBuild.releaseId,
      });
      activateRelease({
        dbPath,
        workDir,
        appId: 'independent-app',
        environment: 'local',
        targetReleaseId: independentBuild.releaseId,
        expectedReleaseGeneration: prepIndependent.expectedReleaseGeneration,
      });

      // 4. Boot local servers on ephemeral ports and verify HTTP + Chromium (JS enabled & disabled).
      launched = await launchScenarioServers({
        dbPath,
        workDir,
        ports: [portProvider, portConsumer, portIndependent],
        requireProcessStats: true,
      });
      expect(launched.servers).toHaveLength(3);

      // Provider HTTP checks
      const provRootRes = await request.get(`${originProvider}/`);
      expect(provRootRes.status()).toBe(200);
      expect(parseCanonicalLink(provRootRes.headers()['link'])).toBe(`${originProvider}/`);
      expect(await provRootRes.text()).not.toMatch(/<script\b/i);

      const provGuideRes = await request.get(`${originProvider}/docs/guide`);
      expect(provGuideRes.status()).toBe(200);
      expect(parseCanonicalLink(provGuideRes.headers()['link'])).toBe(`${originProvider}/docs/guide`);
      expect(await provGuideRes.text()).toBe(expectedGuideBody);

      // Consumer HTTP checks: / and /learn/start 200, unselected /docs/guide and /missing 404
      const consRootRes = await request.get(`${originConsumer}/`);
      expect(consRootRes.status()).toBe(200);
      expect(parseCanonicalLink(consRootRes.headers()['link'])).toBe(`${originConsumer}/`);
      expect(await consRootRes.text()).not.toMatch(/<script\b/i);

      const consGuideRes = await request.get(`${originConsumer}/learn/start`);
      expect(consGuideRes.status()).toBe(200);
      expect(parseCanonicalLink(consGuideRes.headers()['link'])).toBe(`${originConsumer}/learn/start`);
      expect(await consGuideRes.text()).toBe(expectedGuideBody);

      const consDocsGuideRes = await request.get(`${originConsumer}/docs/guide`);
      expect(consDocsGuideRes.status()).toBe(404);
      const consMissingRes = await request.get(`${originConsumer}/missing`);
      expect(consMissingRes.status()).toBe(404);

      // Independent HTTP checks
      const indRootRes = await request.get(`${originIndependent}/`);
      expect(indRootRes.status()).toBe(200);
      expect(parseCanonicalLink(indRootRes.headers()['link'])).toBe(`${originIndependent}/`);
      expect(await indRootRes.text()).not.toMatch(/<script\b/i);
      expect((await request.get(`${originIndependent}/learn/start`)).status()).toBe(404);

      // Verify in headless Chromium with both javaScriptEnabled: true and false.
      for (const jsEnabled of [true, false]) {
        await verifyHtmlInChromium(
          browser,
          `${originProvider}/docs/guide`,
          'Published Guide Body A',
          jsEnabled,
        );
        await verifyHtmlInChromium(
          browser,
          `${originConsumer}/learn/start`,
          'Published Guide Body A',
          jsEnabled,
        );
        await verifyHtmlInChromium(
          browser,
          `${originIndependent}/`,
          'Independent Shell Home',
          jsEnabled,
        );
      }

      // Zero /host/ dispatches across all three servers.
      for (const server of launched.servers) {
        expect(server.stats!().hostDispatches).toBe(0);
      }

      // 5. Revoke provider `guide` export.
      const rev = revokePublishedExport({
        dbPath,
        packageId: 'provider-guide',
        version: '1.0.0',
        exportName: 'guide',
      });
      expect(rev.revoked).toBe(true);

      // Consumer v1 (which depends on revoked guide) immediately serves 410.
      expect((await request.get(`${originConsumer}/learn/start`)).status()).toBe(410);

      // initHello for a new app depending on the revoked guide rejects with ContractError.
      const lateConsumerJson = join(rootDir, 'late-consumer.app.json');
      writeJson(lateConsumerJson, {
        schemaVersion: 1,
        id: 'late-consumer-app',
        name: 'Late Consumer App',
        environment: 'local',
        domains: ['http://127.0.0.1:19999'],
        plugins: [{ id: 'consumer-shell', version: '1.0.0', exports: ['shell'] }],
        publicPages: [{ path: '/learn/start', exportName: 'guide' }],
        assembledExports: [
          {
            packageId: 'provider-guide',
            version: '1.0.0',
            exportName: 'guide',
            asRole: 'public-page',
            artifactDigest: builtGuide.artifactDigest,
          },
        ],
      });
      await buildApp({
        appJsonPath: lateConsumerJson,
        workDir,
        pluginDirs: { 'consumer-shell': consumerShellDir },
        publishedExports: [publishedGuide],
      });
      expectContractErrorSync(
        () => initHello({ dbPath, workDir, allowedOrigins: ['http://127.0.0.1:19999'] }),
        /revoked/i,
        'initHello with revoked guide dependency',
      );

      // Activate clean Consumer v2, then verify rollback to v1 rejects with ContractError.
      const prepV2 = prepareActivation({
        dbPath,
        workDir,
        appId: 'consumer-app',
        environment: 'local',
        targetReleaseId: consumerV2Build.releaseId,
      });
      const actV2 = activateRelease({
        dbPath,
        workDir,
        appId: 'consumer-app',
        environment: 'local',
        targetReleaseId: consumerV2Build.releaseId,
        expectedReleaseGeneration: prepV2.expectedReleaseGeneration,
      });

      expectContractErrorSync(
        () =>
          prepareActivation({
            dbPath,
            workDir,
            appId: 'consumer-app',
            environment: 'local',
            targetReleaseId: consumerV1Build.releaseId,
          }),
        /revoked/i,
        'prepareActivation rollback to revoked v1',
      );

      expectContractErrorSync(
        () =>
          activateRelease({
            dbPath,
            workDir,
            appId: 'consumer-app',
            environment: 'local',
            targetReleaseId: consumerV1Build.releaseId,
            expectedReleaseGeneration: actV2.releaseGeneration,
          }),
        /revoked/i,
        'activateRelease rollback to revoked v1',
      );

      // Independent App remains completely unaffected and readable.
      const indAfterRevoke = await request.get(`${originIndependent}/`);
      expect(indAfterRevoke.status()).toBe(200);
      expect(parseCanonicalLink(indAfterRevoke.headers()['link'])).toBe(`${originIndependent}/`);
      await verifyHtmlInChromium(
        browser,
        `${originIndependent}/`,
        'Independent Shell Home',
        false,
      );
      for (const server of launched.servers) {
        expect(server.stats!().hostDispatches).toBe(0);
      }
    } finally {
      if (launched) {
        await launched.close().catch(() => {});
      }
      await expectPortBindable(portProvider).catch(() => {});
      await expectPortBindable(portConsumer).catch(() => {});
      await expectPortBindable(portIndependent).catch(() => {});
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
