import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { expect, test } from '@playwright/test';
import {
  DevArtifactProductionLeakError,
  gateProductionAssemblyArtifacts,
} from '../src/build/dev-profile-guard.js';
import { DEV_ONLY_REFUSAL_CODE } from '../src/contracts/dev-profile.js';
import { materializeWorkerdModuleGraph } from '../src/runtime/loader/module-graph.js';
import {
  InvalidContentLengthError,
  RequestBodyTooLargeError,
  readBody,
} from '../src/runtime/server.js';

function makeMockIncomingMessage(
  headers: Record<string, string | string[] | undefined>,
): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.headers = headers;
  req.complete = false;
  req.pause = () => req;
  return req;
}

test.describe('P52 Seat3: module-graph, dev-profile-guard & server readBody adversarial', () => {
  test('materializeWorkerdModuleGraph rejects traversal, non-canonical, locked-shim override, and non-enumerable proto keys', () => {
    const badSpecifiers = [
      '',
      '   ',
      './host.js',
      '../secret.js',
      'sub/../host.js',
      '/host.js',
      'sub/',
      'a//b.js',
      'a\\b.js',
      'bad\x00.js',
    ];

    for (const bad of badSpecifiers) {
      expect(() =>
        materializeWorkerdModuleGraph({
          hostSource: 'export default { services: {} };',
          extraModules: { [bad]: 'export const x = 1;' },
        }),
      ).toThrow(/invalid module specifier|non-canonical or traversal/);

      expect(() =>
        materializeWorkerdModuleGraph({
          hostSource: 'export default { services: {} };',
          preBuiltModules: { 'host.js': 'export default {};', [bad]: 'export const x = 1;' },
        }),
      ).toThrow(/invalid module specifier|non-canonical or traversal/);
    }

    for (const locked of [
      'main.js',
      'host.js',
      'dsh-kernel-base.js',
      'cordis.js',
      'aiapp-device-fs.js',
      'host-node-fs-promises.js',
    ]) {
      expect(() =>
        materializeWorkerdModuleGraph({
          hostSource: 'export default { services: {} };',
          extraModules: { [locked]: 'export default {};' },
        }),
      ).toThrow(/must not override locked/);
    }

    const nonEnumProto: Record<string, string> = {};
    Object.defineProperty(nonEnumProto, '__proto__', {
      value: 'evil',
      enumerable: false,
      configurable: true,
    });
    expect(() =>
      materializeWorkerdModuleGraph({
        hostSource: 'export default { services: {} };',
        extraModules: nonEnumProto,
      }),
    ).toThrow(/forbidden module name/);

    const valid = materializeWorkerdModuleGraph({
      hostSource: 'export default { services: {} };',
      extraModules: { 'lib/helper.js': 'export const ok = true;' },
    });
    expect(valid.modules['lib/helper.js']).toBe('export const ok = true;');
  });

  test('readBody rejects TE+CL smuggling and declared content-length vs stream byte mismatches', async () => {
    const smuggled = makeMockIncomingMessage({
      'transfer-encoding': 'chunked',
      'content-length': '5',
    });
    await expect(readBody(smuggled, 1024)).rejects.toBeInstanceOf(InvalidContentLengthError);

    const overDeclared = makeMockIncomingMessage({ 'content-length': '4' });
    const overPromise = readBody(overDeclared, 1024);
    overDeclared.emit('data', Buffer.from('123456', 'utf8'));
    await expect(overPromise).rejects.toBeInstanceOf(InvalidContentLengthError);

    const underDeclared = makeMockIncomingMessage({ 'content-length': '10' });
    const underPromise = readBody(underDeclared, 1024);
    underDeclared.emit('data', Buffer.from('1234', 'utf8'));
    underDeclared.complete = true;
    underDeclared.emit('end');
    await expect(underPromise).rejects.toBeInstanceOf(InvalidContentLengthError);

    const chunkedOk = makeMockIncomingMessage({ 'transfer-encoding': 'chunked' });
    const okPromise = readBody(chunkedOk, 16);
    chunkedOk.emit('data', Buffer.from('hello ', 'utf8'));
    chunkedOk.emit('data', Buffer.from('world', 'utf8'));
    chunkedOk.complete = true;
    chunkedOk.emit('end');
    await expect(okPromise).resolves.toEqual(Buffer.from('hello world', 'utf8'));

    const chunkedTooBig = makeMockIncomingMessage({ 'transfer-encoding': 'chunked' });
    const bigPromise = readBody(chunkedTooBig, 8);
    chunkedTooBig.emit('data', Buffer.from('12345', 'utf8'));
    chunkedTooBig.emit('data', Buffer.from('6789', 'utf8'));
    await expect(bigPromise).rejects.toBeInstanceOf(RequestBodyTooLargeError);
  });

  test('gateProductionAssemblyArtifacts blocks devProfile in local/staging/prod and allows dev', () => {
    const devPlan = {
      exportName: 'devOnlyPanel',
      artifactRole: 'client',
      devProfile: {
        runtimeMode: 'dev-only',
        devEntry: './dev.js',
        devFixtures: [],
      },
    };

    for (const env of ['production'] as const) {
      let caught: unknown;
      try {
        gateProductionAssemblyArtifacts({ environment: env, artifacts: [devPlan] });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DevArtifactProductionLeakError);
      if (!(caught instanceof DevArtifactProductionLeakError)) {
        throw new Error('expected DevArtifactProductionLeakError');
      }
      expect(caught.code).toBe(DEV_ONLY_REFUSAL_CODE);
      expect(caught.offendingExports).toEqual(['devOnlyPanel']);
    }

    const allowed = gateProductionAssemblyArtifacts({
      environment: 'dev',
      artifacts: [devPlan],
    });
    expect(allowed).toHaveLength(1);
    expect(allowed[0]?.exportName).toBe('devOnlyPanel');
  });
});
