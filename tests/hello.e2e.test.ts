/**
 * Black-box acceptance for the first runnable aiapp-core kernel (SPEC phase 1).
 *
 * Scenario 1: full hello (shell + client + host).
 * Scenario 2: the same hello with only the shell export selected.
 *
 * Every scenario uses its own temp directory, its own empty database and its
 * own free port; nothing is shared between them. The declarations are copied
 * into the scenario temp dir with the whole `domains` field replaced by the
 * scenario origin list (single-origin scenarios keep the round-1 behavior).
 *
 * Round-2 contract sync (all 15 round-1 tests preserved):
 * - lock.plugins[].source must be exactly { kind: 'local' } (1.1).
 * - /_aiapp/stats carries hostLastDispatch (null before the first dispatch;
 *   runtime marker 'workerd' after a real dispatch) (1.5 / 1.6 / 2.4).
 *
 * This file only exercises the public interfaces:
 *   src/build/index.ts, src/control/index.ts, src/runtime/server.ts, src/runtime/catalog.ts
 */
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  expect,
  test,
  type BrowserContext,
  type Page,
} from '@playwright/test';

import type { AdminSnapshot, ArtifactRecord, CompositionLock, DevServer, LockPlugin, Row } from './helpers/contracts.js';
import {
  exampleFullAppJson,
  helloPluginDir,
  loadBuildModule,
  loadCatalogModule,
  loadControlModule,
  loadKernelAdminModule,
  loadServerModule,
  shellOnlyFixtureJson,
} from './helpers/modules.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';
import { snapshotCompare } from './helpers/snapshotCompare.js';
import {
  expectHostLastDispatch,
  expectStatsShape,
  fetchStatsJson,
  STATS_KEYS,
} from './helpers/statsHttp.js';

/** Content digest: 64 lowercase hex chars, optionally prefixed with "sha256:". */
const DIGEST_RE = /^(?:sha256:)?[0-9a-f]{64}$/;

function normalizeDigest(digest: string): string {
  return digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
}

function artifactFile(workDir: string, digest: string): string {
  return join(workDir, 'artifacts', normalizeDigest(digest));
}

function listArtifactFiles(workDir: string): string[] {
  const dir = join(workDir, 'artifacts');
  return readdirSync(dir)
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isFile())
    .map((path) => path.split('/').pop() ?? path);
}

function pathnameOf(url: string): string {
  return new URL(url).pathname;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorNameOf(err: unknown): string {
  return err instanceof Error ? err.name : '';
}

/**
 * True when every user table in the catalog database has zero rows.
 * Used for the negative-init fallback check: if a failed initHello leaves a
 * database file behind, it must not contain any data.
 */
function catalogTablesAllEmpty(dbPath: string): boolean {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];
    for (const { name } of tables) {
      const row = db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number | bigint };
      if (Number(row.n) > 0) {
        return false;
      }
    }
    return true;
  } finally {
    db.close();
  }
}

// fetchStatsJson / expectStatsShape live in ./helpers/statsHttp.js (shared
// with the round-2 scenarios and extended with hostLastDispatch checks).

test.describe('场景一：完整 hello（shell + client + host）', () => {
  test.describe.configure({ mode: 'serial' });

  let scenario: Scenario | undefined;
  let server: DevServer | undefined;
  let releaseId = '';
  let lock: CompositionLock | undefined;
  let s1: AdminSnapshot | undefined;
  let jsContext: BrowserContext | undefined;
  let jsPage: Page | undefined;
  let jsRequests: string[] = [];

  test.beforeAll(async () => {
    const port = await pickPort();
    scenario = makeScenario({ name: 'hello-full', fixturePath: exampleFullAppJson(), ports: [port] });
  });

  test.afterAll(async () => {
    if (jsContext) await jsContext.close().catch(() => {});
    if (server) await server.close().catch(() => {});
    cleanupScenario(scenario);
  });

  test('1.1 buildApp：成功生成锁与制品，releaseId 为内容摘要', async () => {
    const { buildApp } = await loadBuildModule();
    const result = await buildApp({
      appJsonPath: scenario!.appJsonPath,
      workDir: scenario!.workDir,
      pluginDirs: { 'hello-plugin': helloPluginDir() },
    });
    releaseId = result.releaseId;
    lock = result.lock;

    expect(
      releaseId,
      `releaseId 应为 64 位十六进制摘要（可带 sha256: 前缀），实际：${releaseId}`,
    ).toMatch(DIGEST_RE);
    expect(result.workDir).toBe(scenario!.workDir);

    const lockJsonPath = join(scenario!.workDir, 'lock.json');
    expect(existsSync(lockJsonPath), 'workDir 缺少 lock.json').toBe(true);
    const lockOnDisk = JSON.parse(readFileSync(lockJsonPath, 'utf8')) as CompositionLock;
    expect(lockOnDisk, 'lock.json 内容应与 buildApp 返回的 lock 一致').toEqual(lock);

    const records = lock.artifacts;
    expect(Array.isArray(records), 'lock.artifacts 缺失或不是数组').toBe(true);
    expect((records as ArtifactRecord[]).length, 'lock.artifacts 不应为空').toBeGreaterThan(0);

    const roles = (records as ArtifactRecord[]).map((record) => String(record.role)).sort();
    expect(
      roles,
      '完整声明（DSH 模式）应恰好产生 shell-source/index-html/client-script/host-module/dsh-kernel-base 各一份',
    ).toEqual(['client-script', 'dsh-kernel-base', 'host-module', 'index-html', 'shell-source']);

    // 契约同步：lock.plugins[].source 必须恰为 { kind: 'local' }（发布身份
    // 不携带机器本地路径；源位置只允许出现在 build-info.json 轨迹里）。
    const lockPlugins = lock.plugins as LockPlugin[] | undefined;
    expect(Array.isArray(lockPlugins), 'lock.plugins 缺失或不是数组').toBe(true);
    expect(lockPlugins, '完整声明应恰好引用 1 个插件').toHaveLength(1);
    expect(
      lockPlugins![0]!.source,
      `lock.plugins[0].source 应恰为 { kind: "local" }（不得含机器本地 path），实际：${JSON.stringify(lockPlugins![0]!.source)}`,
    ).toEqual({ kind: 'local' });
    expect(
      lockPlugins![0]!.selectedExports,
      'lock.plugins[0].selectedExports 应记录选中的导出',
    ).toEqual(['shell', 'client', 'host']);

    for (const record of records as ArtifactRecord[]) {
      expect(String(record.digest), `制品 ${String(record.role)} 的 digest 格式不对`).toMatch(
        DIGEST_RE,
      );
      expect(
        typeof record.mediaType === 'string' && record.mediaType.length > 0,
        `制品 ${String(record.role)} 缺少 mediaType`,
      ).toBe(true);
      expect(
        typeof record.byteSize === 'number' &&
          Number.isInteger(record.byteSize) &&
          record.byteSize > 0,
        `制品 ${String(record.role)} 缺少正整数 byteSize`,
      ).toBe(true);
    }

    const files = listArtifactFiles(scenario!.workDir);
    expect(
      files.length,
      `workDir/artifacts 文件数 ${files.length} 应等于 lock.artifacts 数 ${(records as ArtifactRecord[]).length}`,
    ).toBe((records as ArtifactRecord[]).length);
    for (const record of records as ArtifactRecord[]) {
      expect(
        existsSync(artifactFile(scenario!.workDir, String(record.digest))),
        `缺少制品文件 artifacts/${normalizeDigest(String(record.digest))}（目录内容：${files.join(', ')}）`,
      ).toBe(true);
    }
  });

  test('1.2 initHello：空库初始化成功；二次初始化零变更', async () => {
    expect(lock, '前置：1.1 的构建结果缺失').toBeTruthy();
    const control = await loadControlModule();
    const { prepareDshKernel } = await loadKernelAdminModule();
    prepareDshKernel({ dbPath: scenario!.dbPath, workDir: scenario!.workDir, version: '0.2.2-rc.4' });
    const initArgs = {
      dbPath: scenario!.dbPath,
      workDir: scenario!.workDir,
      allowedOrigins: [scenario!.origin],
    };

    const first = await control.initHello(initArgs);
    expect(first.releaseCreated, '首次 initHello 应创建发布').toBe(true);
    expect(first.releaseId, 'initHello 登记的 releaseId 应与 buildApp 一致').toBe(releaseId);
    expect(first.entriesRegistered, '首次 initHello 应登记本次准许的 origin').toContain(
      scenario!.origin,
    );

    s1 = await control.adminReadState(scenario!.dbPath);
    expect(s1.apps, 'apps 应恰有 1 行').toHaveLength(1);
    expect(s1.apps[0]?.['id'], 'apps[0].id 应为 hello').toBe('hello');
    expect(s1.entries, 'entries 应恰有 1 行').toHaveLength(1);
    expect(s1.entries[0]?.['origin'], 'entries[0].origin 应为本次准许的 origin').toBe(
      scenario!.origin,
    );
    expect(s1.entries[0]?.['revoked'], 'entries[0].revoked 应为 0').toBe(0);
    expect(s1.releases, 'releases 应恰有 1 行').toHaveLength(1);
    expect(s1.releases[0]?.['id'], 'releases[0].id 应为 releaseId').toBe(releaseId);
    expect(s1.appEnvironments, 'app_environments 应恰有 1 行').toHaveLength(1);
    expect(
      s1.appEnvironments[0]?.['active_release_id'],
      'app_environments[0].active_release_id 应为 releaseId',
    ).toBe(releaseId);
    expect(s1.releaseArtifacts, 'release_artifacts 行数应等于锁中制品数').toHaveLength(
      (lock!.artifacts as ArtifactRecord[]).length,
    );
    const lockRecords = lock!.artifacts as ArtifactRecord[];
    for (const record of lockRecords) {
      const row = (s1.releaseArtifacts as Row[]).find((r) => r['role'] === record.role);
      expect(row, `release_artifacts 缺少 role=${String(record.role)} 的行`).toBeTruthy();
      expect(
        normalizeDigest(String(row!['digest'])),
        `role=${String(record.role)} 登记的摘要与锁不一致`,
      ).toBe(normalizeDigest(record.digest));
      expect(row!['release_id'], `role=${String(record.role)} 的 release_id 应为 releaseId`).toBe(
        releaseId,
      );
    }
    expect(s1.migrations.length, 'migrations 应至少登记一次迁移').toBeGreaterThanOrEqual(1);

    const second = await control.initHello(initArgs);
    expect(second.releaseCreated, '第二次 initHello 不得重建发布').toBe(false);
    expect(second.releaseId).toBe(releaseId);
    expect(second.entriesRegistered, '第二次 initHello 不应有新增入口').toEqual([]);

    const s2 = await control.adminReadState(scenario!.dbPath);
    snapshotCompare(s2, s1);
  });

  test('1.2b 负路径（D6）：清单外域名初始化报错，不建立绑定', async () => {
    expect(lock, '前置：构建结果缺失').toBeTruthy();
    const control = await loadControlModule();
    const negativeDbPath = join(scenario!.root, 'negative-origin.sqlite');
    let initError: unknown;
    try {
      await control.initHello({
        dbPath: negativeDbPath,
        workDir: scenario!.workDir,
        // 刻意不含 app.json（场景副本）所请求的 origin：清单外域名必须整体失败
        allowedOrigins: ['http://127.0.0.1:9', 'http://127.0.0.1:10'],
      });
    } catch (err) {
      initError = err;
    }
    expect(initError, '清单外域名的 initHello 必须抛错').toBeTruthy();
    expect(
      errorNameOf(initError),
      `错误应为 ContractError，实际：${errorNameOf(initError) || String(initError)}`,
    ).toContain('ContractError');

    // 首选结果：库文件根本未创建；允许的兜底：留下库文件但所有表全空。
    if (existsSync(negativeDbPath)) {
      expect(
        catalogTablesAllEmpty(negativeDbPath),
        '初始化失败若留下库文件，其中不得写入任何数据行',
      ).toBe(true);
    }
  });

  test('1.2c 负路径（D9）：选中不存在的导出，构建失败并指出包、版本、导出名', async () => {
    const { buildApp } = await loadBuildModule();
    const badJsonPath = join(scenario!.root, 'app-bad-export.json');
    const base = JSON.parse(readFileSync(scenario!.appJsonPath, 'utf8')) as Record<string, unknown>;
    const bad: Record<string, unknown> = {
      ...base,
      plugins: [{ id: 'hello-plugin', version: '1.0.0', exports: ['nope'] }],
    };
    writeFileSync(badJsonPath, `${JSON.stringify(bad, null, 2)}\n`, 'utf8');

    let buildError: unknown;
    try {
      await buildApp({
        appJsonPath: badJsonPath,
        workDir: join(scenario!.root, 'work-bad-export'),
        pluginDirs: { 'hello-plugin': helloPluginDir() },
      });
    } catch (err) {
      buildError = err;
    }
    expect(buildError, '选中不存在的导出必须使构建失败').toBeTruthy();
    const message = messageOf(buildError);
    expect(message, `错误信息应包含插件 id "hello-plugin"，实际：${message}`).toContain(
      'hello-plugin',
    );
    expect(message, `错误信息应包含版本 "1.0.0"，实际：${message}`).toContain('1.0.0');
    expect(message, `错误信息应包含导出名 "nope"，实际：${message}`).toContain('nope');
  });

  test('1.3 运行时只读连接：INSERT 被拒且数据不变', async () => {
    expect(s1, '前置：S1 快照缺失').toBeTruthy();
    const catalog = await loadCatalogModule();
    const db = await catalog.openRuntimeReadOnly(scenario!.dbPath);

    let writeError: unknown;
    try {
      db.prepare('INSERT INTO entries DEFAULT VALUES').run();
    } catch (err) {
      writeError = err;
    }
    expect(writeError, '只读连接执行 INSERT INTO entries 未抛错').toBeTruthy();
    expect(
      messageOf(writeError),
      `错误信息应包含 readonly，实际：${messageOf(writeError)}`,
    ).toMatch(/readonly/i);
    db.close();

    const control = await loadControlModule();
    const s3 = await control.adminReadState(scenario!.dbPath);
    snapshotCompare(s3, s1!);
  });

  test('1.4 禁用 JS：首页正文与初始文案可读，响应带 x-aiapp-release', async ({ browser }) => {
    const serverModule = await loadServerModule();
    server = await serverModule.startDevServer({
      dbPath: scenario!.dbPath,
      workDir: scenario!.workDir,
      port: scenario!.port,
    });
    expect(server.port, 'dev server 应监听指定端口').toBe(scenario!.port);
    expect(server.origin, 'dev server origin 应与场景 origin 一致').toBe(scenario!.origin);

    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    const response = await page.goto(`${scenario!.origin}/`);
    expect(response?.status(), 'GET / 应为 200').toBe(200);
    expect(
      response?.headers()['x-aiapp-release'],
      '成功响应应带 x-aiapp-release 且等于 releaseId',
    ).toBe(releaseId);

    const h1 = page.locator('h1').first();
    await expect(h1).toBeVisible();
    const h1Text = ((await h1.textContent()) ?? '').trim();
    expect(h1Text.length, 'h1 正文不应为空').toBeGreaterThan(0);

    const responseBox = page.locator('#hello-response');
    await expect(responseBox).toBeVisible();
    const initialText = ((await responseBox.textContent()) ?? '').trim();
    expect(initialText.length, '#hello-response 初始文案不应为空').toBeGreaterThan(0);

    await context.close();
  });

  test('1.5 JS 冷开：按钮就绪前宿主零加载、零派发，页面无 /host/ 请求', async ({ browser }) => {
    expect(server, '前置：dev server 未启动').toBeTruthy();
    jsContext = await browser.newContext({ javaScriptEnabled: true });
    jsPage = await jsContext.newPage();
    jsRequests = [];
    jsPage.on('request', (request) => {
      jsRequests.push(request.url());
    });

    await jsPage!.goto(`${scenario!.origin}/`);
    await expect(jsPage!.locator('#hello-button[data-client-ready="true"]')).toBeVisible();

    const httpStats = await fetchStatsJson(scenario!.origin, jsContext.request);
    expectStatsShape(httpStats);
    expect(httpStats['entryChecks'] as number, 'entryChecks 应至少为 1').toBeGreaterThanOrEqual(1);
    expect(httpStats['hostModuleLoads'] as number, '宿主模块加载次数应为 0').toBe(0);
    expect(httpStats['hostDispatches'] as number, '宿主派发次数应为 0').toBe(0);
    expect(
      httpStats['hostLastDispatch'],
      '点击前 hostLastDispatch 应为 null（Worker 未绑定）',
    ).toBe(null);

    const live = server!.stats();
    for (const key of STATS_KEYS) {
      if (key === 'requests') continue;
      expect(live[key], `stats().${key} 与 /_aiapp/stats 的值不一致`).toBe(httpStats[key]);
    }
    expect(
      live.hostLastDispatch,
      'stats().hostLastDispatch 与 /_aiapp/stats 的值不一致',
    ).toEqual(httpStats['hostLastDispatch']);

    const hostPaths = jsRequests.map(pathnameOf).filter((path) => path.startsWith('/host/'));
    expect(hostPaths, `页面网络记录不应出现 /host/ 请求：${hostPaths.join(', ')}`).toEqual([]);
  });

  test('1.6 点击一次：恰好一次宿主调用并渲染其响应', async () => {
    expect(jsPage, '前置：JS 页面缺失').toBeTruthy();
    const page = jsPage!;
    await page.locator('#hello-button').click();
    await expect(page.locator('#hello-response')).toContainText('from aiapp-core host');

    const greetRequests = jsRequests.map(pathnameOf).filter((path) => path === '/host/greet');
    expect(
      greetRequests,
      `到 /host/greet 的请求应恰好 1 次，实际 ${greetRequests.length} 次`,
    ).toHaveLength(1);

    const stats = server!.stats();
    expect(stats.hostDispatches, 'hostDispatches 应为 1').toBe(1);
    expect(stats.hostModuleLoads, 'hostModuleLoads 应为 1').toBe(1);
    // 契约同步：真实动态 Worker 路径的派发留痕（响应片段须含宿主 message）。
    expectHostLastDispatch(stats as unknown as Row, {
      service: 'greet',
      status: 200,
      runtime: 'workerd',
      snippetContains: 'from aiapp-core host',
    });
  });

  test('1.7 目录暂不可用：新请求 503、不派发宿主；恢复后无需重新初始化', async () => {
    expect(server, '前置：dev server 未启动').toBeTruthy();
    expect(jsContext, '前置：浏览器上下文缺失').toBeTruthy();
    const srv = server!;
    const request = jsContext!.request;

    // 预热：确认当前一切正常
    const warm = await request.get(`${scenario!.origin}/`);
    expect(warm.status(), '预热 GET / 应为 200').toBe(200);

    const before = srv.stats();
    renameSync(scenario!.dbPath, `${scenario!.dbPath}.gone`);
    try {
      const pageDuring = await request.get(`${scenario!.origin}/`);
      expect(pageDuring.status(), '目录不可用时 GET / 应为 503').toBe(503);
      const postDuring = await request.post(`${scenario!.origin}/host/greet`, {
        data: { name: 'e2e' },
      });
      expect(postDuring.status(), '目录不可用时 POST /host/greet 应为 503').toBe(503);

      const during = srv.stats();
      expect(during.hostDispatches, '目录不可用期间不得派发宿主').toBe(before.hostDispatches);
      expect(during.unavailable, 'stats.unavailable 应增加').toBeGreaterThan(before.unavailable);
    } finally {
      renameSync(`${scenario!.dbPath}.gone`, scenario!.dbPath);
    }

    const recovered = await request.get(`${scenario!.origin}/`);
    expect(recovered.status(), '目录恢复后 GET / 应重新为 200').toBe(200);
    expect(
      recovered.headers()['x-aiapp-release'],
      '恢复后的成功响应应带 x-aiapp-release',
    ).toBe(releaseId);

    await srv.close();
    server = undefined;
    await expectPortBindable(scenario!.port);
  });
});

test.describe('场景二：只选 shell 的同一 hello', () => {
  test.describe.configure({ mode: 'serial' });

  let scenario: Scenario | undefined;
  let server: DevServer | undefined;
  let releaseId = '';
  let jsContext: BrowserContext | undefined;
  let jsRequests: string[] = [];

  test.beforeAll(async () => {
    const port = await pickPort();
    scenario = makeScenario({ name: 'hello-shell-only', fixturePath: shellOnlyFixtureJson(), ports: [port] });
  });

  test.afterAll(async () => {
    if (jsContext) await jsContext.close().catch(() => {});
    if (server) await server.close().catch(() => {});
    cleanupScenario(scenario);
  });

  test('2.0 声明对照：除 domains 与 plugins[0].exports 外逐字段全等', async () => {
    const full = JSON.parse(readFileSync(exampleFullAppJson(), 'utf8')) as Row;
    const shellOnly = JSON.parse(readFileSync(shellOnlyFixtureJson(), 'utf8')) as Row;

    // 两处刻意差异必须精确如此（同一 App、同一插件版本、只改选中导出）：
    expect(full['plugins']).toEqual([
      { id: 'hello-plugin', version: '1.0.0', exports: ['shell', 'client', 'host'] },
    ]);
    expect(shellOnly['plugins']).toEqual([
      { id: 'hello-plugin', version: '1.0.0', exports: ['shell'] },
    ]);

    // 其余一切字段（含未来新增的顶层字段）必须逐字段递归全等，防止声明漂移
    // 绕过「同一 App、同一插件」前提。domains 被刻意豁免：每个场景都会用
    // 自己的 origin 重写它；dshKernel 仅允许出现在带 host 导出的完整声明中（纯 shell 不载宿主/DSH）。
    expect(full['dshKernel'], '完整声明应绑定 DSH 精简内核').toBeTruthy();
    expect(shellOnly['dshKernel'], '纯 shell 声明不得绑定 DSH 内核').toBeUndefined();
    const fullCopy = structuredClone(full);
    const shellCopy = structuredClone(shellOnly);
    delete fullCopy['domains'];
    delete shellCopy['domains'];
    delete fullCopy['dshKernel'];
    delete shellCopy['dshKernel'];
    const fullPlugins = fullCopy['plugins'] as Record<string, unknown>[];
    const shellPlugins = shellCopy['plugins'] as Record<string, unknown>[];
    expect(fullPlugins, '完整声明应恰好引用 1 个插件').toHaveLength(1);
    expect(shellPlugins, 'shell-only 声明应恰好引用 1 个插件').toHaveLength(1);
    delete fullPlugins[0]!['exports'];
    delete shellPlugins[0]!['exports'];
    expect(
      shellCopy,
      'shell-only 声明必须与完整声明逐字段全等（除 domains、dshKernel 与 plugins[0].exports）',
    ).toEqual(fullCopy);
  });

  test('2.1 buildApp：仅 shell 制品，index-html 不含脚本', async () => {
    const { buildApp } = await loadBuildModule();
    const result = await buildApp({
      appJsonPath: scenario!.appJsonPath,
      workDir: scenario!.workDir,
      pluginDirs: { 'hello-plugin': helloPluginDir() },
    });
    releaseId = result.releaseId;
    expect(releaseId, 'releaseId 应为内容摘要').toMatch(DIGEST_RE);

    const records = result.lock.artifacts;
    expect(Array.isArray(records), 'lock.artifacts 缺失或不是数组').toBe(true);
    expect((records as ArtifactRecord[]).length, 'lock.artifacts 不应为空').toBeGreaterThan(0);

    const roles = (records as ArtifactRecord[]).map((record) => String(record.role));
    const allowed = new Set(['shell-source', 'index-html']);
    const unexpected = roles.filter((role) => !allowed.has(role));
    expect(
      unexpected,
      `只选 shell 时锁中不得出现其他角色，实际出现：${unexpected.join(', ')}`,
    ).toEqual([]);
    expect(roles, '应包含 index-html 制品').toContain('index-html');
    expect(roles, '应包含 shell-source 制品').toContain('shell-source');

    const files = listArtifactFiles(scenario!.workDir);
    expect(
      files.length,
      `workDir/artifacts 文件数 ${files.length} 应等于 lock.artifacts 数 ${(records as ArtifactRecord[]).length}`,
    ).toBe((records as ArtifactRecord[]).length);

    const indexRecord = (records as ArtifactRecord[]).find(
      (record) => record.role === 'index-html',
    );
    expect(indexRecord, '锁中缺少 index-html 制品').toBeTruthy();
    const bytes = readFileSync(artifactFile(scenario!.workDir, indexRecord!.digest), 'utf8');
    expect(bytes.toLowerCase(), 'index-html 制品不得包含 "<script"').not.toContain('<script');
  });

  test('2.2 initHello 并启动 dev server（端口 P2）', async () => {
    const control = await loadControlModule();
    const first = await control.initHello({
      dbPath: scenario!.dbPath,
      workDir: scenario!.workDir,
      allowedOrigins: [scenario!.origin],
    });
    expect(first.releaseCreated, '首次 initHello 应创建发布').toBe(true);

    const serverModule = await loadServerModule();
    server = await serverModule.startDevServer({
      dbPath: scenario!.dbPath,
      workDir: scenario!.workDir,
      port: scenario!.port,
    });
    expect(server.port).toBe(scenario!.port);
    expect(server.origin).toBe(scenario!.origin);
  });

  test('2.3 JS 开启：无脚本与宿主请求；就绪标志永不出现；点击无网络请求', async ({ browser }) => {
    expect(server, '前置：dev server 未启动').toBeTruthy();
    jsContext = await browser.newContext({ javaScriptEnabled: true });
    const page = await jsContext.newPage();
    jsRequests = [];
    page.on('request', (request) => {
      jsRequests.push(request.url());
    });

    await page.goto(`${scenario!.origin}/`);
    await page.waitForSelector('body');
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(2000); // 再等一小段，确认脚本请求与就绪标志都不会出现

    const paths = jsRequests.map(pathnameOf);
    const assetScripts = paths.filter((path) => /^\/assets\/.+\.(js|mjs)$/i.test(path));
    expect(assetScripts, `不得出现 /assets/*.js 请求：${assetScripts.join(', ')}`).toEqual([]);
    const hostRequests = paths.filter((path) => path.startsWith('/host/'));
    expect(hostRequests, `不得出现 /host/ 请求：${hostRequests.join(', ')}`).toEqual([]);

    const button = page.locator('#hello-button');
    await expect(button, '#hello-button 应存在于页面').toHaveCount(1);
    await expect(
      page.locator('#hello-button[data-client-ready="true"]'),
      'data-client-ready="true" 永不应出现',
    ).toHaveCount(0);

    const textBefore = ((await page.locator('#hello-response').textContent()) ?? '').trim();
    const requestCountBefore = jsRequests.length;
    const urlBefore = page.url();

    await button.click();
    await page.waitForTimeout(1000);

    expect(
      jsRequests.length,
      `点击按钮不得产生任何网络请求（点击前 ${requestCountBefore}，点击后 ${jsRequests.length}）`,
    ).toBe(requestCountBefore);
    expect(page.url(), '点击按钮不得引起导航').toBe(urlBefore);
    const textAfter = ((await page.locator('#hello-response').textContent()) ?? '').trim();
    expect(textAfter, '点击后 #hello-response 文案应保持不变').toBe(textBefore);
    expect(textBefore.length, '#hello-response 初始文案不应为空').toBeGreaterThan(0);

    await jsContext.close();
    jsContext = undefined;
  });

  test('2.4 宿主导出未注册：直接 POST /host/greet 得 404，统计为零', async ({ request }) => {
    expect(server, '前置：dev server 未启动').toBeTruthy();
    const response = await request.post(`${scenario!.origin}/host/greet`, {
      data: { name: 'e2e' },
    });
    expect(response.status(), '未选 host 时 POST /host/greet 应为 404').toBe(404);
    const stats = server!.stats();
    expect(stats.hostModuleLoads, 'hostModuleLoads 应为 0').toBe(0);
    expect(stats.hostDispatches, 'hostDispatches 应为 0').toBe(0);
    expect(stats.loaderGets, '只选 shell 时 loaderGets 应为 0').toBe(0);
    expect(stats.loaderBinds, '只选 shell 时 loaderBinds 应为 0').toBe(0);
    // 契约同步：只选 shell 时 Worker Loader 从未被调用——最近派发留痕恒为 null。
    expect(stats.hostLastDispatch, '未选 host 时 hostLastDispatch 应为 null').toBe(null);
  });

  test('2.5 禁用 JS 的上下文正文仍可读', async ({ browser }) => {
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    const response = await page.goto(`${scenario!.origin}/`);
    expect(response?.status(), 'GET / 应为 200').toBe(200);
    await expect(page.locator('h1').first()).toBeVisible();
    await context.close();
  });
});
