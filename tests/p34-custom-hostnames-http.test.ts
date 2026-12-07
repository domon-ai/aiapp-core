// P34 Seat 1 — custom-hostnames HTTP surface (Playwright track, port band
// 19900-19909 only). A test-local node:http adapter maps the registry onto
// routes and a test-only DNS TXT stub backs the injected reader, then the
// suite drives the wire behavior matrix with Playwright's request context and
// a real chromium page:
// - register/verify/activate/revoke/resolve with literal statuses: 400
//   structural, 403 reserved/SSRF, 404 unknown and revoked-instant-404 on the
//   routing face, 409 occupied and illegal-transition.
// - the ownership challenge flows through the wire: the TXT stub holds exactly
//   the issued challenge value, and a stale serial's TXT value must fail.
// - egress-check route pins the resolved-address gate on the wire.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

import { expect, test, type Page } from '@playwright/test';

import {
  ForbiddenResolvedAddressError,
  IllegalHostnameTransitionError,
  ReservedHostnameError,
  assertPublicResolvedAddress,
  classifyResolvedAddress,
  matchOwnershipChallenge,
  type DnsTxtReader,
} from '../src/contracts/custom-hostnames.js';
import { ContractError } from '../src/contracts/errors.js';
import {
  HostnameOccupiedError,
  type CustomHostnameChallenge,
  type CustomHostnameRegistry,
} from '../src/control/custom-hostnames.js';
import {
  activateCustomHostname,
  createCustomHostnameRegistry,
  getCustomHostnameRecord,
  recordOwnershipVerification,
  registerCustomHostname,
  resolveActiveCustomHostname,
  revokeCustomHostname,
} from '../src/control/custom-hostnames.js';
import { expectPortBindable, pickPort, releasePorts } from './helpers/pickPort.js';

const INDEX_HTML = `<!doctype html><html><body><div id="result" data-done="false">pending</div>
<script>
(async () => {
  const el = document.getElementById('result');
  try {
    const hostname = 'browser.customer-domains.net';
    const reg = await fetch('/hostnames/' + hostname + '/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId: 'browser-app', environment: 'production' }),
    });
    const regBody = await reg.json();
    await fetch('/__dns/' + encodeURIComponent(regBody.challenge.txtName), {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ values: [regBody.challenge.txtValue] }),
    });
    const verify = await fetch('/hostnames/' + hostname + '/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId: 'browser-app' }),
    });
    const verifyBody = await verify.json();
    const activate = await fetch('/hostnames/' + hostname + '/activate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId: 'browser-app' }),
    });
    const resolve = await fetch('/resolve/' + hostname);
    const resolveBody = await resolve.json();
    el.textContent = 'reg=' + reg.status + ' verify=' + verify.status + '/' + verifyBody.verified +
      ' activate=' + activate.status + '/' + resolveBody.record.status +
      ' resolve=' + resolve.status + '/' + resolveBody.record.appId;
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
  readonly dns: Map<string, string[]>;
  close(): Promise<void>;
}

function sendJson(res: ServerResponse, status: number, payload: unknown, log?: string[]): void {
  const text = JSON.stringify(payload);
  if (log) log.push(`${status}:${text}`);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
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

function mapRegistryError(res: ServerResponse, err: unknown, log?: string[]): void {
  if (
    err instanceof HostnameOccupiedError ||
    err instanceof ReservedHostnameError ||
    err instanceof ForbiddenResolvedAddressError ||
    err instanceof IllegalHostnameTransitionError
  ) {
    sendJson(res, err.httpStatus, { error: { code: err.code, httpStatus: err.httpStatus, message: err.message } }, log);
    return;
  }
  if (err instanceof ContractError) {
    const status = err.message.includes('not-found') ? 404 : 400;
    sendJson(
      res,
      status,
      { error: { code: status === 404 ? 'not-found' : 'invalid-request', message: err.message } },
      log,
    );
    return;
  }
  sendJson(res, 500, { error: { code: 'internal', message: err instanceof Error ? err.message : String(err) } }, log);
}

const stubReaderFor = (dns: Map<string, string[]>): DnsTxtReader => ({
  readTxtRecords: async (name: string) => dns.get(name) ?? [],
});

async function route(
  segments: string[],
  method: string,
  req: IncomingMessage,
  res: ServerResponse,
  registry: CustomHostnameRegistry,
  dns: Map<string, string[]>,
  log: string[],
): Promise<boolean> {
  if (segments[0] === '__dns' && segments.length === 2 && method === 'PUT') {
    const body = parseJsonBody(await readBody(req), res, log);
    if (body === null) return true;
    const values = body['values'];
    if (!Array.isArray(values) || values.some((v) => typeof v !== 'string')) {
      sendJson(res, 400, { error: { code: 'invalid-request', message: 'values must be a string array' } }, log);
      return true;
    }
    const name = decodeURIComponent(segments[1] ?? '');
    dns.set(name, values as string[]);
    sendJson(res, 200, { name, count: values.length }, log);
    return true;
  }

  if (segments[0] === 'egress-check' && segments.length === 2 && method === 'GET') {
    const ip = segments[1] ?? '';
    try {
      const addressClass = assertPublicResolvedAddress(decodeURIComponent(ip), 'egress.target');
      sendJson(res, 200, { ip, addressClass, routable: true }, log);
    } catch (err) {
      mapRegistryError(res, err, log);
    }
    return true;
  }

  if (segments[0] === 'resolve' && segments.length === 2 && method === 'GET') {
    try {
      const record = resolveActiveCustomHostname(registry, decodeURIComponent(segments[1] ?? ''));
      if (!record) {
        sendJson(
          res,
          404,
          { error: { code: 'not-routable', message: `hostname ${segments[1]} has no active registration` } },
          log,
        );
        return true;
      }
      sendJson(res, 200, { status: 'active', record }, log);
    } catch (err) {
      mapRegistryError(res, err, log);
    }
    return true;
  }

  if (segments[0] !== 'hostnames' || segments.length < 2) return false;
  let hostname: string;
  try {
    hostname = decodeURIComponent(segments[1] ?? '');
  } catch {
    sendJson(res, 400, { error: { code: 'invalid-request', message: 'malformed percent-encoding' } }, log);
    return true;
  }

  if (segments.length === 2 && method === 'GET') {
    const record = getCustomHostnameRecord(registry, hostname);
    if (!record) {
      sendJson(res, 404, { error: { code: 'not-found', message: `hostname ${hostname} is not registered` } }, log);
      return true;
    }
    sendJson(res, 200, record, log);
    return true;
  }

  if (segments.length !== 3 || method !== 'POST') return false;
  const action = segments[2] ?? '';
  const body = parseJsonBody(await readBody(req), res, log);
  if (body === null) return true;

  try {
    if (action === 'register') {
      const { record, challenge } = registerCustomHostname(registry, {
        hostname,
        appId: body['appId'],
        environment: body['environment'],
      });
      sendJson(res, 201, { record, challenge }, log);
      return true;
    }
    if (action === 'verify') {
      const result = await recordOwnershipVerification(registry, {
        hostname,
        appId: body['appId'],
        reader: stubReaderFor(dns),
      });
      sendJson(res, 200, result, log);
      return true;
    }
    if (action === 'activate') {
      const record = activateCustomHostname(registry, { hostname, appId: body['appId'] });
      sendJson(res, 200, record, log);
      return true;
    }
    if (action === 'revoke') {
      const record = revokeCustomHostname(registry, { hostname, appId: body['appId'] });
      sendJson(res, 200, record, log);
      return true;
    }
  } catch (err) {
    mapRegistryError(res, err, log);
    return true;
  }
  return false;
}

async function startHarness(): Promise<HttpHarness> {
  const port = await pickPort({ min: 19900, max: 19909 });
  const registry = createCustomHostnameRegistry();
  const dns = new Map<string, string[]>();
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
        if (await route(segments, method, req, res, registry, dns, responseLog)) return;
        sendJson(res, 404, { error: { code: 'not-found', message: 'unknown route' } }, responseLog);
      } catch (err) {
        mapRegistryError(res, err, responseLog);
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
    dns,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

test.describe('P34 custom-hostnames HTTP 面（端口 19900-19909）', () => {
  test.describe.configure({ mode: 'serial' });

  let harness: HttpHarness | undefined;
  let origin = '';
  let wireChallenge: CustomHostnameChallenge | undefined;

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

  test('H1 端口落在 19900-19909 带内', () => {
    expect(harness?.port).toBeGreaterThanOrEqual(19900);
    expect(harness?.port).toBeLessThanOrEqual(19909);
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:199\d\d$/);
  });

  test('H2 注册 201：record + 挑战形态；重复注册跨 appId 409', async ({ request }) => {
    const registered = await request.post(`${origin}/hostnames/wire.customer-domains.net/register`, {
      data: { appId: 'wire-app', environment: 'production' },
    });
    expect(registered.status()).toBe(201);
    const body = (await registered.json()) as {
      record: Record<string, unknown>;
      challenge: CustomHostnameChallenge;
    };
    expect(body.record).toMatchObject({
      hostname: 'wire.customer-domains.net',
      appId: 'wire-app',
      environment: 'production',
      status: 'pending_dns',
      serial: 1,
    });
    expect(body.challenge.txtName).toBe('_aiapp-ownership.wire.customer-domains.net');
    expect(body.challenge.txtValue).toMatch(/^aiapp-ownership-verify=[0-9a-f]{64}\.[0-9a-f]{8}$/);
    wireChallenge = body.challenge;

    const duplicate = await request.post(`${origin}/hostnames/wire.customer-domains.net/register`, {
      data: { appId: 'other-app', environment: 'staging' },
    });
    expect(duplicate.status()).toBe(409);
    const dupBody = (await duplicate.json()) as { error: { code: string; message: string } };
    expect(dupBody.error.code).toBe('hostname-occupied');
    expect(dupBody.error.message).toContain('wire-app');
  });

  test('H3 预留域 403、单标签 403、畸形 400', async ({ request }) => {
    const reserved = await request.post(`${origin}/hostnames/app.localhost/register`, {
      data: { appId: 'wire-app', environment: 'production' },
    });
    expect(reserved.status()).toBe(403);
    expect(((await reserved.json()) as { error: { code: string } }).error.code).toBe('reserved-hostname');

    const single = await request.post(`${origin}/hostnames/myapp/register`, {
      data: { appId: 'wire-app', environment: 'production' },
    });
    expect(single.status()).toBe(403);

    const malformed = await request.post(`${origin}/hostnames/exa%20mple.com/register`, {
      data: { appId: 'wire-app', environment: 'production' },
    });
    expect(malformed.status()).toBe(400);
  });

  test('H4 未验证即激活：400 verification-required', async ({ request }) => {
    const activated = await request.post(`${origin}/hostnames/wire.customer-domains.net/activate`, {
      data: { appId: 'wire-app' },
    });
    expect(activated.status()).toBe(400);
    expect(((await activated.json()) as { error: { message: string } }).error.message).toContain(
      'verification-required',
    );
  });

  test('H5 验证错值 verified=false；激活仍被拒', async ({ request }) => {
    harness?.dns.set('_aiapp-ownership.wire.customer-domains.net', ['aiapp-ownership-verify=deadbeef.00000001']);
    const wrong = await request.post(`${origin}/hostnames/wire.customer-domains.net/verify`, {
      data: { appId: 'wire-app' },
    });
    expect(wrong.status()).toBe(200);
    const wrongBody = (await wrong.json()) as { verified: boolean; reason: string };
    expect(wrongBody.verified).toBe(false);
    expect(wrongBody.reason).toBe('token-not-found');
    const activated = await request.post(`${origin}/hostnames/wire.customer-domains.net/activate`, {
      data: { appId: 'wire-app' },
    });
    expect(activated.status()).toBe(400);
  });

  test('H6 全链：DNS 挑战 → verify 200 → activate 200 → resolve 200', async ({ request }) => {
    expect(wireChallenge).toBeDefined();
    harness?.dns.set(wireChallenge!.txtName, ['v=spf1 -all', wireChallenge!.txtValue]);

    const verified = await request.post(`${origin}/hostnames/wire.customer-domains.net/verify`, {
      data: { appId: 'wire-app' },
    });
    expect(verified.status()).toBe(200);
    const verifyBody = (await verified.json()) as { verified: boolean; reason: string; expectedTxtName: string };
    expect(verifyBody.verified).toBe(true);
    expect(verifyBody.reason).toBe('match');
    expect(verifyBody.expectedTxtName).toBe('_aiapp-ownership.wire.customer-domains.net');

    const activated = await request.post(`${origin}/hostnames/wire.customer-domains.net/activate`, {
      data: { appId: 'wire-app' },
    });
    expect(activated.status()).toBe(200);
    expect(((await activated.json()) as { status: string }).status).toBe('active');

    const resolved = await request.get(`${origin}/resolve/wire.customer-domains.net`);
    expect(resolved.status()).toBe(200);
    expect(((await resolved.json()) as { record: { appId: string } }).record.appId).toBe('wire-app');

    const activeRegister = await request.post(`${origin}/hostnames/wire.customer-domains.net/register`, {
      data: { appId: 'sneaky-app', environment: 'production' },
    });
    expect(activeRegister.status()).toBe(409);
  });

  test('H7 撤销即时失效：resolve 立即 404；verify 面 400；激活 409 非法转换', async ({ request }) => {
    const revoked = await request.post(`${origin}/hostnames/wire.customer-domains.net/revoke`, {
      data: {},
    });
    expect(revoked.status()).toBe(200);
    expect(((await revoked.json()) as { status: string }).status).toBe('revoked');

    const resolved = await request.get(`${origin}/resolve/wire.customer-domains.net`);
    expect(resolved.status()).toBe(404);
    expect(((await resolved.json()) as { error: { code: string } }).error.code).toBe('not-routable');

    const verifyFace = await request.post(`${origin}/hostnames/wire.customer-domains.net/verify`, {
      data: { appId: 'wire-app' },
    });
    expect(verifyFace.status()).toBe(400);
    expect(((await verifyFace.json()) as { error: { message: string } }).error.message).toContain('not-pending');

    const activated = await request.post(`${origin}/hostnames/wire.customer-domains.net/activate`, {
      data: { appId: 'wire-app' },
    });
    expect(activated.status()).toBe(409);
    expect(((await activated.json()) as { error: { code: string } }).error.code).toBe('illegal-transition');
  });

  test('H8 重入：新 serial 新挑战；旧 TXT 失效（一次性）', async ({ request }) => {
    const staleChallenge = wireChallenge!.txtValue;
    const registered = await request.post(`${origin}/hostnames/wire.customer-domains.net/register`, {
      data: { appId: 'reentry-app', environment: 'staging' },
    });
    expect(registered.status()).toBe(201);
    const body = (await registered.json()) as {
      record: { serial: number; status: string };
      challenge: CustomHostnameChallenge;
    };
    expect(body.record.serial).toBe(2);
    expect(body.record.status).toBe('pending_dns');
    expect(body.challenge.txtValue).not.toBe(staleChallenge);

    harness?.dns.set('_aiapp-ownership.wire.customer-domains.net', [staleChallenge]);
    const stale = await request.post(`${origin}/hostnames/wire.customer-domains.net/verify`, {
      data: { appId: 'reentry-app' },
    });
    expect(stale.status()).toBe(200);
    const staleBody = (await stale.json()) as { verified: boolean; reason: string };
    expect(staleBody.verified).toBe(false);
    expect(staleBody.reason).toBe('token-not-found');

    harness?.dns.set('_aiapp-ownership.wire.customer-domains.net', [body.challenge.txtValue]);
    const fresh = await request.post(`${origin}/hostnames/wire.customer-domains.net/verify`, {
      data: { appId: 'reentry-app' },
    });
    expect(((await fresh.json()) as { verified: boolean }).verified).toBe(true);
    const activated = await request.post(`${origin}/hostnames/wire.customer-domains.net/activate`, {
      data: { appId: 'reentry-app' },
    });
    expect(((await activated.json()) as { status: string }).status).toBe('active');
  });

  test('H9 egress 门：环回/映射私网/NAT64 环回/CGNAT 403、公网 200、畸形 400', async ({ request }) => {
    const loopback = await request.get(`${origin}/egress-check/127.0.0.1`);
    expect(loopback.status()).toBe(403);
    expect(((await loopback.json()) as { error: { code: string } }).error.code).toBe('forbidden-resolved-address');

    const mapped = await request.get(`${origin}/egress-check/${encodeURIComponent('::ffff:10.0.0.1')}`);
    expect(mapped.status()).toBe(403);

    const nat64 = await request.get(`${origin}/egress-check/${encodeURIComponent('64:ff9b::7f00:1')}`);
    expect(nat64.status()).toBe(403);

    const cgnat = await request.get(`${origin}/egress-check/100.64.0.1`);
    expect(cgnat.status()).toBe(403);

    const publicIp = await request.get(`${origin}/egress-check/8.8.8.8`);
    expect(publicIp.status()).toBe(200);
    expect(((await publicIp.json()) as { addressClass: string }).addressClass).toBe('public');

    const malformed = await request.get(`${origin}/egress-check/127.0.0.01`);
    expect(malformed.status()).toBe(400);
  });

  test('H10 未知 hostname：GET 404、revoke 404、resolve 404', async ({ request }) => {
    const got = await request.get(`${origin}/hostnames/ghost.customer-domains.net`);
    expect(got.status()).toBe(404);
    const revoked = await request.post(`${origin}/hostnames/ghost.customer-domains.net/revoke`, {
      data: {},
    });
    expect(revoked.status()).toBe(404);
    const resolved = await request.get(`${origin}/resolve/ghost.customer-domains.net`);
    expect(resolved.status()).toBe(404);
  });

  test('H11 真浏览器 fetch 全链（注册→DNS→验证→激活→解析）', async ({ browser }) => {
    const context = await browser.newContext();
    const page: Page = await context.newPage();
    await page.goto(`${origin}/`);
    const result = page.locator('#result');
    await expect(result).toHaveAttribute('data-done', 'true', { timeout: 20000 });
    const text = (await result.textContent()) ?? '';
    expect(text).toContain('reg=201');
    expect(text).toContain('verify=200/true');
    expect(text).toContain('activate=200/active');
    expect(text).toContain('resolve=200/browser-app');
    await context.close();
  });

  test('H12 契约工具面在 HTTP 套件内自检（精确匹配 + 映射 v4 复核）', () => {
    expect(matchOwnershipChallenge('a', ['a'])).toBe(true);
    expect(classifyResolvedAddress('::ffff:8.8.8.8')).toBe('public');
  });
});
