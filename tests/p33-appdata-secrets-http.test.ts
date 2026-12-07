// P33 Seat 1 — Facet C: AppData + Secrets capability contracts over a real
// HTTP surface (Playwright track, port band 19900-19909 only).
// A test-local node:http adapter maps the two contract modules onto routes and
// the suite drives the resulting behavior matrix with Playwright's request
// context and a real chromium page:
// - AppData: open/put/get/list/delete with 200/400/404 plus the 413/429 joint
//   error semantics as literal HTTP status codes; cross-tuple invisibility on
//   the wire.
// - Secrets: write-only metadata, metadata-only listings, deterministic audit
//   line, malformed namespace 400, delete-then-404; every collected response
//   body is scanned for plaintext fragments (never-echo invariant).
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

import { expect, test, type Page } from '@playwright/test';

import {
  AppDataLimitError,
  createAppDataStore,
  openAppDataScope,
  parseAppDataKey,
  type AppDataScope,
} from '../src/contracts/appdata.js';
import {
  createSecretsVault,
  deleteSecret,
  formatSecretAuditLine,
  listSecretMeta,
  parseSecretName,
  parseSecretsNamespace,
  putSecret,
  querySecretMeta,
  type SecretWriteMeta,
} from '../src/contracts/secrets.js';
import { ContractError } from '../src/contracts/errors.js';
import { expectPortBindable, pickPort, releasePorts } from './helpers/pickPort.js';

const PLAINTEXT = 'wire-secret-q33-MARKER-material';
const FRAGMENT = 'q33-MARKER';

const INDEX_HTML = `<!doctype html><html><body><div id="result" data-done="false">pending</div>
<script>
(async () => {
  const el = document.getElementById('result');
  try {
    const open = await fetch('/appdata/web-app/users/web-user', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ quota: { maxTotalBytes: 1000, maxValueBytes: 500, maxEntries: 10 } }),
    });
    const put = await fetch('/appdata/web-app/users/web-user/entries/greeting', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: { hello: 'from-browser' } }),
    });
    const got = await fetch('/appdata/web-app/users/web-user/entries/greeting');
    const body = await got.json();
    el.textContent = 'open=' + open.status + ' put=' + put.status + ' value=' + JSON.stringify(body.value);
    el.setAttribute('data-done', 'true');
  } catch (err) {
    el.textContent = 'failed: ' + String(err);
    el.setAttribute('data-done', 'true');
  }
})();
</script></body></html>
`;

interface HttpHarness {
  readonly origin: string;
  readonly port: number;
  readonly responseLog: string[];
  close(): Promise<void>;
}

interface ScopedEntry {
  readonly scope: AppDataScope;
}

function sendJson(res: ServerResponse, status: number, payload: unknown, log?: string[]): void {
  const text = JSON.stringify(payload);
  if (log) log.push(`${status}:${text ?? ''}`);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(text);
}

function sendText(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      text += chunk;
    });
    req.on('end', () => resolve(text));
    req.on('error', reject);
  });
}

function parseJsonBody(raw: string, res: ServerResponse, log?: string[]): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw.length > 0 ? raw : 'null');
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      sendJson(res, 400, { error: { code: 'invalid-request', message: 'body must be a JSON object' } }, log);
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    sendJson(res, 400, { error: { code: 'invalid-request', message: 'body must be valid JSON' } }, log);
    return null;
  }
}

async function handleAppData(
  segments: string[],
  method: string,
  req: IncomingMessage,
  res: ServerResponse,
  stores: { store: ReturnType<typeof createAppDataStore>; scopes: Map<string, ScopedEntry> },
  log: string[],
): Promise<boolean> {
  if (segments[0] !== 'appdata') return false;
  const rest = segments.slice(1);
  if (rest.length < 3) {
    sendJson(res, 400, { error: { code: 'invalid-request', message: 'expected /appdata/:appId/users/:userId/...' } }, log);
    return true;
  }
  let appId: string;
  let userId: string;
  try {
    appId = decodeURIComponent(rest[0] ?? '');
    userId = rest[1] === 'users' ? decodeURIComponent(rest[2] ?? '') : '';
  } catch {
    sendJson(res, 400, { error: { code: 'invalid-request', message: 'malformed percent-encoding' } }, log);
    return true;
  }
  if (rest[1] !== 'users' || userId.length === 0) {
    sendJson(res, 400, { error: { code: 'invalid-request', message: 'expected /appdata/:appId/users/:userId/...' } }, log);
    return true;
  }
  const tupleKey = `${appId}\u0000${userId}`;

  if (rest.length === 3 && method === 'POST') {
    const body = parseJsonBody(await readBody(req), res, log);
    if (body === null) return true;
    try {
      const scope = openAppDataScope(stores.store, { appId, userId, quota: body['quota'] });
      stores.scopes.set(tupleKey, { scope });
      sendJson(res, 200, { appId, userId, usage: scope.usage() }, log);
    } catch (err) {
      mapContractError(res, err, log);
    }
    return true;
  }

  const entry = stores.scopes.get(tupleKey);
  if (!entry) {
    sendJson(res, 400, { error: { code: 'scope-not-open', message: `scope ${appId}/${userId} is not open` } }, log);
    return true;
  }
  if (rest.length === 3 && method === 'GET') {
    sendJson(res, 200, { keys: entry.scope.list(), usage: entry.scope.usage() }, log);
    return true;
  }
  if (rest.length === 5 && rest[3] === 'entries') {
    let key: string;
    try {
      key = parseAppDataKey(decodeURIComponent(rest[4] ?? ''));
    } catch (err) {
      mapContractError(res, err, log);
      return true;
    }
    if (method === 'PUT') {
      const body = parseJsonBody(await readBody(req), res, log);
      if (body === null) return true;
      try {
        sendJson(res, 200, entry.scope.set(key, body['value']), log);
      } catch (err) {
        mapContractError(res, err, log);
      }
      return true;
    }
    if (method === 'GET') {
      const value = entry.scope.get(key);
      if (value === undefined) {
        sendJson(res, 404, { error: { code: 'not-found', message: `key ${key} not found` } }, log);
        return true;
      }
      sendJson(res, 200, { key, value }, log);
      return true;
    }
    if (method === 'DELETE') {
      const deleted = entry.scope.delete(key);
      sendJson(res, deleted ? 200 : 404, deleted ? { deleted } : { error: { code: 'not-found', message: `key ${key} not found` } }, log);
      return true;
    }
  }
  sendJson(res, 404, { error: { code: 'not-found', message: 'unknown appdata route' } }, log);
  return true;
}

function mapContractError(res: ServerResponse, err: unknown, log?: string[]): void {
  if (err instanceof AppDataLimitError) {
    sendJson(res, err.httpStatus, {
      error: { code: err.code, httpStatus: err.httpStatus, message: err.message },
    }, log);
    return;
  }
  if (err instanceof ContractError) {
    sendJson(res, 400, { error: { code: 'invalid-request', message: err.message } }, log);
    return;
  }
  sendJson(res, 500, { error: { code: 'internal', message: err instanceof Error ? err.message : String(err) } }, log);
}

async function handleSecrets(
  segments: string[],
  method: string,
  req: IncomingMessage,
  res: ServerResponse,
  vault: ReturnType<typeof createSecretsVault>,
  log: string[],
): Promise<boolean> {
  if (segments[0] !== 'secrets' && segments[0] !== 'audit') return false;
  const rest = segments.slice(1);
  if (rest.length < 1) {
    sendJson(res, 400, { error: { code: 'invalid-request', message: 'expected /secrets/:namespace/...' } }, log);
    return true;
  }
  let namespace: string;
  try {
    namespace = parseSecretsNamespace(decodeURIComponent(rest[0] ?? ''));
  } catch (err) {
    mapContractError(res, err, log);
    return true;
  }

  if (segments[0] === 'audit' && rest.length === 2 && method === 'GET') {
    let name: string;
    try {
      name = parseSecretName(decodeURIComponent(rest[1] ?? ''));
    } catch (err) {
      mapContractError(res, err, log);
      return true;
    }
    const meta = querySecretMeta(vault, { namespace, name });
    if (!meta) {
      sendJson(res, 404, { error: { code: 'not-found', message: `secret ${namespace}/${name} not found` } }, log);
      return true;
    }
    sendText(res, 200, formatSecretAuditLine(meta));
    return true;
  }

  if (segments[0] !== 'secrets') return false;
  if (rest.length === 1 && method === 'POST') {
    const body = parseJsonBody(await readBody(req), res, log);
    if (body === null) return true;
    try {
      const meta: SecretWriteMeta = putSecret(vault, {
        namespace,
        name: body['name'],
        plaintext: body['plaintext'],
      });
      sendJson(res, 201, meta, log);
    } catch (err) {
      mapContractError(res, err, log);
    }
    return true;
  }
  if (rest.length === 1 && method === 'GET') {
    sendJson(res, 200, { namespace, entries: listSecretMeta(vault, namespace) }, log);
    return true;
  }
  if (rest.length === 2) {
    let name: string;
    try {
      name = parseSecretName(decodeURIComponent(rest[1] ?? ''));
    } catch (err) {
      mapContractError(res, err, log);
      return true;
    }
    if (method === 'GET') {
      const meta = querySecretMeta(vault, { namespace, name });
      if (!meta) {
        sendJson(res, 404, { error: { code: 'not-found', message: `secret ${namespace}/${name} not found` } }, log);
        return true;
      }
      sendJson(res, 200, meta, log);
      return true;
    }
    if (method === 'DELETE') {
      const deleted = deleteSecret(vault, { namespace, name });
      sendJson(res, deleted ? 200 : 404, deleted ? { deleted } : { error: { code: 'not-found', message: `secret ${namespace}/${name} not found` } }, log);
      return true;
    }
  }
  sendJson(res, 404, { error: { code: 'not-found', message: 'unknown secrets route' } }, log);
  return true;
}

async function startHarness(): Promise<HttpHarness> {
  const port = await pickPort({ min: 19900, max: 19909 });
  const stores = { store: createAppDataStore(), scopes: new Map<string, ScopedEntry>() };
  const vault = createSecretsVault();
  const responseLog: string[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      const method = req.method ?? 'GET';
      const segments = url.pathname.split('/').filter((segment) => segment.length > 0);
      try {
        if (segments.length === 0 && method === 'GET') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(INDEX_HTML);
          return;
        }
        if (await handleAppData(segments, method, req, res, stores, responseLog)) return;
        if (await handleSecrets(segments, method, req, res, vault, responseLog)) return;
        sendJson(res, 404, { error: { code: 'not-found', message: 'unknown route' } }, responseLog);
      } catch (err) {
        mapContractError(res, err, responseLog);
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    responseLog,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

test.describe('P33 AppData+Secrets HTTP 面（端口 19900-19909）', () => {
  test.describe.configure({ mode: 'serial' });

  let harness: HttpHarness | undefined;
  let origin = '';
  let allResponseBodyLog: string[] = [];

  test.beforeAll(async () => {
    harness = await startHarness();
    origin = harness.origin;
  });

  test.afterAll(async () => {
    if (harness) {
      await harness.close();
      await expectPortBindable(harness.port);
      releasePorts(harness.port);
    }
  });

  function recordBody(text: string): string {
    allResponseBodyLog.push(text);
    return text;
  }

  test('H1 端口落在 19900-19909 带内', () => {
    expect(harness?.port).toBeGreaterThanOrEqual(19900);
    expect(harness?.port).toBeLessThanOrEqual(19909);
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:199\d\d$/);
  });

  test('H2 AppData 开域：200 + 零 usage；重复开域幂等', async ({ request }) => {
    const quota = { maxTotalBytes: 100, maxValueBytes: 50, maxEntries: 2 };
    const first = await request.post(`${origin}/appdata/matrix-app/users/u1`, { data: { quota } });
    expect(first.status()).toBe(200);
    const firstBody = recordBody(await first.text());
    expect(JSON.parse(firstBody)).toEqual({ appId: 'matrix-app', userId: 'u1', usage: { totalBytes: 0, entries: 0 } });

    const again = await request.post(`${origin}/appdata/matrix-app/users/u1`, { data: { quota } });
    expect(again.status()).toBe(200);
    expect(recordBody(await again.text())).toBe(firstBody);

    const conflicting = await request.post(`${origin}/appdata/matrix-app/users/u1`, {
      data: { quota: { maxTotalBytes: 1000, maxValueBytes: 50, maxEntries: 2 } },
    });
    expect(conflicting.status()).toBe(400);
    expect(recordBody(await conflicting.text())).toContain('quota');
  });

  test('H3 未开域即读写：400 fail-closed', async ({ request }) => {
    const put = await request.put(`${origin}/appdata/never-opened/users/u9/entries/k`, { data: { value: 1 } });
    expect(put.status()).toBe(400);
    expect(recordBody(await put.text())).toContain('scope-not-open');
  });

  test('H4 AppData set/get 往返：200，元信息与值逐字段一致', async ({ request }) => {
    const put = await request.put(`${origin}/appdata/matrix-app/users/u1/entries/profile.name`, {
      data: { value: { display: 'alice', tags: ['a', 'b'] } },
    });
    expect(put.status()).toBe(200);
    const putMeta = JSON.parse(recordBody(await put.text())) as Record<string, unknown>;
    expect(putMeta['key']).toBe('profile.name');
    expect(putMeta['entries']).toBe(1);
    expect(typeof putMeta['byteSize']).toBe('number');
    expect(typeof putMeta['totalBytes']).toBe('number');

    const got = await request.get(`${origin}/appdata/matrix-app/users/u1/entries/profile.name`);
    expect(got.status()).toBe(200);
    expect(JSON.parse(recordBody(await got.text()))).toEqual({
      key: 'profile.name',
      value: { display: 'alice', tags: ['a', 'b'] },
    });
  });

  test('H4b 413/429 联合错误语义作为字面 HTTP 状态（判定序钉死）', async ({ request }) => {
    const quota = { maxTotalBytes: 100, maxValueBytes: 50, maxEntries: 2 };
    const opened = await request.post(`${origin}/appdata/limit-app/users/u1`, { data: { quota } });
    expect(opened.status()).toBe(200);

    const oversizeEmpty = await request.put(`${origin}/appdata/limit-app/users/u1/entries/big`, {
      data: { value: 'x'.repeat(49) },
    });
    expect(oversizeEmpty.status()).toBe(413);
    const oversizeBody = JSON.parse(recordBody(await oversizeEmpty.text())) as Record<string, unknown>;
    expect(oversizeBody['error']).toMatchObject({ code: 'payload-too-large', httpStatus: 413 });

    await request.put(`${origin}/appdata/limit-app/users/u1/entries/a`, { data: { value: 'x'.repeat(48) } });
    await request.put(`${origin}/appdata/limit-app/users/u1/entries/b`, { data: { value: 'y'.repeat(48) } });

    const bothLimit = await request.put(`${origin}/appdata/limit-app/users/u1/entries/c`, {
      data: { value: 'z'.repeat(49) },
    });
    expect(bothLimit.status(), '既超单值又超总量的写入必须 413（判定序）').toBe(413);
    expect(JSON.parse(recordBody(await bothLimit.text()))['error']).toMatchObject({ code: 'payload-too-large' });

    const freed = await request.delete(`${origin}/appdata/limit-app/users/u1/entries/a`);
    expect(freed.status()).toBe(200);
    const refill = await request.put(`${origin}/appdata/limit-app/users/u1/entries/d`, {
      data: { value: 'w' },
    });
    expect(refill.status()).toBe(200);
    const entryOverflow = await request.put(`${origin}/appdata/limit-app/users/u1/entries/c`, {
      data: { value: 'z' },
    });
    expect(entryOverflow.status(), '字节未满但条目触顶必须 429').toBe(429);
    expect(JSON.parse(recordBody(await entryOverflow.text()))['error']).toMatchObject({
      code: 'quota-exceeded',
      httpStatus: 429,
    });
  });

  test('H5 畸形键与污染键：400，值不落库', async ({ request }) => {
    const badKey = await request.put(`${origin}/appdata/matrix-app/users/u1/entries/${encodeURIComponent('a..b')}`, {
      data: { value: 1 },
    });
    expect(badKey.status()).toBe(400);
    expect(recordBody(await badKey.text())).toContain('invalid-request');

    const polluted = await request.put(`${origin}/appdata/matrix-app/users/u1/entries/${encodeURIComponent('x.__proto__')}`, {
      data: { value: 1 },
    });
    expect(polluted.status()).toBe(400);
    expect(recordBody(await polluted.text())).toContain('forbidden');

    const pollutedValue = await request.put(`${origin}/appdata/matrix-app/users/u1/entries/ok`, {
      data: { value: JSON.parse('{"nested":{"__proto__":1}}') },
    });
    expect(pollutedValue.status()).toBe(400);
    expect(recordBody(await pollutedValue.text())).toContain('forbidden');

    const list = await request.get(`${origin}/appdata/matrix-app/users/u1`);
    const listBody = JSON.parse(recordBody(await list.text())) as { keys: string[] };
    expect(listBody.keys).not.toContain('__proto__');
    expect(listBody.keys).not.toContain('x.__proto__');
  });

  test('H6 跨元组不可见：同键异值、list 互斥、404 形态一致', async ({ request }) => {
    await request.post(`${origin}/appdata/matrix-app/users/u2`, {
      data: { quota: { maxTotalBytes: 100, maxValueBytes: 50, maxEntries: 2 } },
    });
    const putOther = await request.put(`${origin}/appdata/matrix-app/users/u2/entries/profile.name`, {
      data: { value: 'u2-value' },
    });
    expect(putOther.status()).toBe(200);

    const gotU1 = await request.get(`${origin}/appdata/matrix-app/users/u1/entries/profile.name`);
    expect(JSON.parse(recordBody(await gotU1.text()))).toEqual({
      key: 'profile.name',
      value: { display: 'alice', tags: ['a', 'b'] },
    });
    const gotU2 = await request.get(`${origin}/appdata/matrix-app/users/u2/entries/profile.name`);
    expect(JSON.parse(recordBody(await gotU2.text()))).toEqual({ key: 'profile.name', value: 'u2-value' });

    const listU1 = await request.get(`${origin}/appdata/matrix-app/users/u1`);
    const listU2 = await request.get(`${origin}/appdata/matrix-app/users/u2`);
    const keysU1 = (JSON.parse(recordBody(await listU1.text())) as { keys: string[] }).keys;
    const keysU2 = (JSON.parse(recordBody(await listU2.text())) as { keys: string[] }).keys;
    expect(keysU1).not.toContain('ghost-of-u2');
    expect(keysU1).toEqual(['profile.name']);
    expect(keysU2).toEqual(['profile.name']);

    const missing = await request.get(`${origin}/appdata/matrix-app/users/u1/entries/ghost-of-u2`);
    expect(missing.status()).toBe(404);
  });

  test('H7 Secrets 写入：201 元信息，指纹形态正确，无明文', async ({ request }) => {
    const wrote = await request.post(`${origin}/secrets/billing`, {
      data: { name: 'api-key', plaintext: PLAINTEXT },
    });
    expect(wrote.status()).toBe(201);
    const wroteText = recordBody(await wrote.text());
    const meta = JSON.parse(wroteText) as Record<string, unknown>;
    expect(meta['namespace']).toBe('billing');
    expect(meta['name']).toBe('api-key');
    expect(meta['fingerprint']).toMatch(/^sha256:[0-9a-f]{12}$/);
    expect(meta['revision']).toBe(1);
    expect(wroteText).not.toContain(FRAGMENT);
    expect(wroteText).not.toContain(PLAINTEXT);
  });

  test('H8 Secrets 列出/查询/审计：仅元信息，响应体明文扫描全绿', async ({ request }) => {
    const listed = await request.get(`${origin}/secrets/billing`);
    expect(listed.status()).toBe(200);
    const listText = recordBody(await listed.text());
    const entries = (JSON.parse(listText) as { entries: Array<Record<string, unknown>> }).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ namespace: 'billing', name: 'api-key' });
    expect(listText).not.toContain(PLAINTEXT);
    expect(listText).not.toContain(FRAGMENT);

    const single = await request.get(`${origin}/secrets/billing/api-key`);
    expect(single.status()).toBe(200);
    expect(recordBody(await single.text())).not.toContain(PLAINTEXT);

    const audit = await request.get(`${origin}/audit/billing/api-key`);
    expect(audit.status()).toBe(200);
    const auditLine = recordBody(await audit.text());
    expect(auditLine).toMatch(/^billing\/api-key fp=sha256:[0-9a-f]{12} bytes=\d+ rev=1$/);

    const malformed = await request.get(`${origin}/secrets/BAD_NS`);
    expect(malformed.status()).toBe(400);
    expect(recordBody(await malformed.text())).toContain('namespace');

    const missing = await request.get(`${origin}/secrets/billing/nope`);
    expect(missing.status()).toBe(404);
  });

  test('H9 Secrets 删除后 404；审计行随之 404', async ({ request }) => {
    const deleted = await request.delete(`${origin}/secrets/billing/api-key`);
    expect(deleted.status()).toBe(200);
    expect(recordBody(await deleted.text())).toBe('{"deleted":true}');

    const gone = await request.get(`${origin}/secrets/billing/api-key`);
    expect(gone.status()).toBe(404);
    const auditGone = await request.get(`${origin}/audit/billing/api-key`);
    expect(auditGone.status()).toBe(404);
  });

  test('H10 真浏览器 fetch 往返：开域→写→读在页面内完成', async ({ browser }) => {
    const context = await browser.newContext();
    const page: Page = await context.newPage();
    await page.goto(`${origin}/`);
    const result = page.locator('#result');
    await expect(result).toHaveAttribute('data-done', 'true', { timeout: 20000 });
    const text = (await result.textContent()) ?? '';
    expect(text).toContain('open=200');
    expect(text).toContain('put=200');
    expect(text).toContain('from-browser');
    await context.close();
  });

  test('H11 全量响应体明文终扫（适配层记录的每一个 JSON 响应）', () => {
    const recorded = allResponseBodyLog.join('\n');
    const serverSide = (harness?.responseLog ?? []).join('\n');
    expect(serverSide.length).toBeGreaterThan(0);
    for (const everything of [recorded, serverSide]) {
      expect(everything).not.toContain(PLAINTEXT);
      expect(everything).not.toContain(FRAGMENT);
    }
  });
});
