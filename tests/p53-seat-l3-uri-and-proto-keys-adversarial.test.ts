import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import { assembleWorkerdModuleMap } from '../src/build/module-map.js';
import { ContractError } from '../src/contracts/errors.js';
import { materializeWorkerdModuleGraph } from '../src/runtime/loader/module-graph.js';
import { parsePluginResourceQuota } from '../src/runtime/quota.js';

async function invokeMainFetch(
  modules: Record<string, string>,
  requestUrl: string,
): Promise<Response> {
  const dir = mkdtempSync(join(tmpdir(), 'aiapp-core-uri-wrapper-'));
  try {
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n', 'utf8');
    writeFileSync(join(dir, 'main.js'), modules['main.js']!, 'utf8');
    writeFileSync(join(dir, 'host.js'), 'export default { services: {} };\n', 'utf8');
    writeFileSync(
      join(dir, 'dsh-kernel-base.js'),
      'export async function openTrustedAppBaseContext() { return { ctx: {}, mount: { batch: async () => {} } }; }\nexport function hostLoaderStatus() { return { entries: [] }; }\n',
      'utf8',
    );
    const mod = (await import(`${pathToFileURL(join(dir, 'main.js')).href}?t=${Date.now()}-${Math.random()}`)) as {
      default: { fetch?: (req: Request) => Promise<Response>; default?: { fetch: (req: Request) => Promise<Response> } };
    };
    const handler = mod.default.fetch ?? mod.default.default?.fetch;
    if (!handler) throw new Error('missing fetch handler');
    return await handler(new Request(requestUrl));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test.describe('Seat L3: decodeURIComponent URIError & Object.getOwnPropertyNames adversarial', () => {
  test('runtime wrapper entrypoints return 400 malformed service path on invalid percent-encoding', async () => {
    const legacyGraph = materializeWorkerdModuleGraph({
      hostSource: 'export default { services: {} };',
    });
    const dshGraph = materializeWorkerdModuleGraph({
      hostSource: 'export default { services: {} };',
      dshKernelSource: 'export const ok = true;',
    });

    for (const badUrl of ['http://host/%E0%A4%A', 'http://host/%ZZ', 'http://host/foo%2']) {
      const legacyRes = await invokeMainFetch(legacyGraph.modules, badUrl);
      expect(legacyRes.status).toBe(400);
      expect(legacyRes.headers.get('x-aiapp-business-invoked')).toBe('0');
      expect(await legacyRes.json()).toEqual({ error: 'malformed service path' });

      const dshRes = await invokeMainFetch(dshGraph.modules, badUrl);
      expect(dshRes.status).toBe(400);
      expect(dshRes.headers.get('x-aiapp-business-invoked')).toBe('0');
      expect(await dshRes.json()).toEqual({ error: 'malformed service path' });
    }
  });

  test('assembleWorkerdModuleMap wrapper entrypoints return 400 malformed service path on invalid percent-encoding', async () => {
    const legacyMap = assembleWorkerdModuleMap({
      hostBytes: Buffer.from('export default { services: {} };', 'utf8'),
    });
    const dshMap = assembleWorkerdModuleMap({
      hostBytes: Buffer.from('export default { services: {} };', 'utf8'),
      dshKernelBytes: Buffer.from('export const ok = true;', 'utf8'),
    });
    const legacyMain = legacyMap.modules.find((m) => m.name === 'main.js')?.bytes.toString('utf8') ?? '';
    const dshMain = dshMap.modules.find((m) => m.name === 'main.js')?.bytes.toString('utf8') ?? '';

    for (const badUrl of ['http://host/%E0%A4%A', 'http://host/%ZZ']) {
      const legacyRes = await invokeMainFetch({ 'main.js': legacyMain }, badUrl);
      expect(legacyRes.status).toBe(400);
      expect(await legacyRes.json()).toEqual({ error: 'malformed service path' });

      const dshRes = await invokeMainFetch({ 'main.js': dshMain }, badUrl);
      expect(dshRes.status).toBe(400);
      expect(await dshRes.json()).toEqual({ error: 'malformed service path' });
    }
  });

  test('parsePluginResourceQuota rejects non-enumerable prototype-pollution and unknown own keys', () => {
    for (const badKey of ['__proto__', 'constructor', 'prototype', 'unknownQuota']) {
      const payload: Record<string, unknown> = { maxDispatchWallMs: 500 };
      Object.defineProperty(payload, badKey, {
        value: { polluted: true },
        enumerable: false,
        configurable: true,
      });
      expect(() => parsePluginResourceQuota(payload, 'testQuota')).toThrow(ContractError);
    }

    const valid = parsePluginResourceQuota({ maxDispatchWallMs: 500, maxInputBytes: 1024 });
    expect(valid.maxDispatchWallMs).toBe(500);
    expect(valid.maxInputBytes).toBe(1024);
    expect(valid.maxConcurrentDispatches).toBeNull();
  });
});
