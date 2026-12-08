import { expect, test } from '@playwright/test';
import { assembleWorkerdModuleMap } from '../src/build/module-map.js';
import { resolveSharedExternals } from '../src/build/packaging.js';
import { ContractError } from '../src/contracts/index.js';

test('resolveSharedExternals inspects non-enumerable hostProvidedExternals properties', () => {
  const hostProvidedExternals: Record<string, string> = {
    react: '19.0.0',
  };
  Object.defineProperty(hostProvidedExternals, '@deepseek-ai/dsh-bad', {
    value: 'not-a-semver',
    enumerable: false,
    configurable: true,
  });

  expect(() =>
    resolveSharedExternals({
      manifestExternals: ['react'],
      hostProvidedExternals,
      where: 'test',
    }),
  ).toThrow(ContractError);
});

test('assembleWorkerdModuleMap guards x-aiapp-internal-context and x-aiapp-dsh-kernel-pin with bounded iterative hasUnsafeJson', () => {
  const legacyMap = assembleWorkerdModuleMap({
    hostBytes: Buffer.from('export default { services: {} };\n', 'utf8'),
  });
  const legacyMain = legacyMap.modules.find((m) => m.name === 'main.js')?.bytes.toString('utf8') ?? '';
  expect(legacyMain).toContain('hasUnsafeJson');
  expect(legacyMain).toContain('cur.d > 64');
  expect(legacyMain).toContain('hasUnsafeJson(trustedContext)');

  const dshMap = assembleWorkerdModuleMap({
    hostBytes: Buffer.from('export default { name: "p", apply() {} };\n', 'utf8'),
    dshKernelBytes: Buffer.from('export function openTrustedAppBaseContext() {} export function hostLoaderStatus() {}\n', 'utf8'),
  });
  const dshMain = dshMap.modules.find((m) => m.name === 'main.js')?.bytes.toString('utf8') ?? '';
  expect(dshMain).toContain('hasUnsafeJson');
  expect(dshMain).toContain('cur.d > 64');
  expect(dshMain).toContain('hasUnsafeJson(trustedContext)');
  expect(dshMain).toContain('hasUnsafeJson(dshKernelPin)');
});
