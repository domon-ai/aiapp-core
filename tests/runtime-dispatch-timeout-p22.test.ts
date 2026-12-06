// P22 Seat 1 — Face C: host-dispatch timeout and the explicit upstream
// error-code mapping table (fail-closed).
// - C1: a host service whose handler never settles must answer a deterministic
//   wall-clock timeout envelope (504 `host_dispatch_timeout`), never hang the
//   request and never surface a raw TimeoutError/500. The timeout path is a
//   binding failure: zero counter increments, zero lastDispatch writes, and a
//   follow-up healthy dispatch on the same server still succeeds.
// - C2: one explicit mapping from executor failures to (status, stable code):
//   404 host_service_not_found / 504 host_dispatch_timeout / 501 passthrough /
//   every unknown upstream status -> 502 upstream_dispatch_error (safe bucket,
//   zero internal detail) / everything else -> 500 internal_error.
// Port band 19900-19909 only (AIAPP_TEST_PORT_BAND).
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { buildApp } from '../src/build/index.js';
import { initHello, prepareDshKernel, runMigrations } from '../src/control/index.js';
import {
  HostArtifactDigestMismatch,
  HostDispatchFailed,
  HostDispatchTimeout,
  HostExecutorDisposed,
  HostModuleInvalid,
  HostServiceNotFound,
} from '../src/runtime/execute.js';
import { createLoaderGateway } from '../src/runtime/loader/index.js';
import type { LoaderDispatchRequest, LoaderGateway } from '../src/runtime/loader/index.js';
import { startDevServer, mapDispatchFailureToEnvelope } from '../src/runtime/server.js';
import type { DevServer } from '../src/runtime/entry.js';
import { repoRoot } from './helpers/modules.js';
import { cleanupScenario, makeScenario, type Scenario } from './helpers/makeScenario.js';
import { expectPortBindable, pickPort } from './helpers/pickPort.js';

const PORT_BAND = { min: 19900, max: 19909 } as const;
const HANG_PLUGIN_DIR = join(repoRoot, 'tests', 'fixtures', 'p22-hang-plugin');
const HANG_APP_JSON = join(repoRoot, 'tests', 'fixtures', 'p22-hang.app.json');

interface DispatchVerdict {
  readonly kind: 'answered' | 'pending';
  readonly status?: number;
  readonly body?: string;
}

async function dispatch(
  port: number,
  path: string,
  body: unknown,
): Promise<{ status: number; body: string }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, body: await res.text() };
}

/** Race a dispatch against a hard guard deadline so a hang fails instead of stalling the suite. */
async function verdictWithin(
  pending: Promise<{ status: number; body: string }>,
  guardMs: number,
): Promise<DispatchVerdict> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<DispatchVerdict>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'pending' }), guardMs);
    timer.unref?.();
  });
  try {
    const result = await Promise.race([pending.then((r) => ({ kind: 'answered' as const, ...r })), guard]);
    return result;
  } finally {
    clearTimeout(timer);
  }
}

async function startHangServer(scenario: Scenario, timeoutMs: number): Promise<DevServer> {
  await buildApp({
    appJsonPath: scenario.appJsonPath,
    workDir: scenario.workDir,
    pluginDirs: { 'hello-plugin': HANG_PLUGIN_DIR },
  });
  runMigrations(scenario.dbPath);
  prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
  initHello({ dbPath: scenario.dbPath, workDir: scenario.workDir, allowedOrigins: scenario.origins });
  return await startDevServer({
    dbPath: scenario.dbPath,
    workDir: scenario.workDir,
    port: scenario.port,
    hostDispatchTimeoutMs: timeoutMs,
  });
}

test.describe('P22 Face C: dispatch timeout and explicit error-code mapping', () => {
  test('C2: the mapping table is explicit and unknown upstream codes land in the safe bucket', () => {
    expect(mapDispatchFailureToEnvelope(new HostServiceNotFound('greet'))).toEqual({
      status: 404,
      errorCode: 'host_service_not_found',
    });
    expect(
      mapDispatchFailureToEnvelope(
        new HostDispatchTimeout('greet', { kind: 'wall-clock-deadline', timeoutMs: 250 }),
      ),
    ).toEqual({ status: 504, errorCode: 'host_dispatch_timeout' });
    expect(
      mapDispatchFailureToEnvelope(new HostDispatchTimeout('greet', { kind: 'backend-runtime-cancel' })),
    ).toEqual({ status: 504, errorCode: 'host_dispatch_timeout' });
    expect(
      mapDispatchFailureToEnvelope(new HostDispatchFailed('greet', 501, 'upstream said no', '{}')),
    ).toEqual({ status: 501, errorCode: null, passthroughBodyText: '{}' });
    for (const unknownStatus of [400, 403, 409, 418, 500, 502, 503]) {
      expect(
        mapDispatchFailureToEnvelope(new HostDispatchFailed('greet', unknownStatus, 'opaque', 'opaque body')),
      ).toEqual({ status: 502, errorCode: 'upstream_dispatch_error' });
    }
    expect(mapDispatchFailureToEnvelope(new HostModuleInvalid('violates contract'))).toEqual({
      status: 500,
      errorCode: 'internal_error',
    });
    expect(
      mapDispatchFailureToEnvelope(new HostArtifactDigestMismatch('/x', 'sha256:a', 'sha256:b')),
    ).toEqual({ status: 500, errorCode: 'internal_error' });
    expect(mapDispatchFailureToEnvelope(new HostExecutorDisposed())).toEqual({
      status: 500,
      errorCode: 'internal_error',
    });
    expect(mapDispatchFailureToEnvelope(new Error('unexpected'))).toEqual({
      status: 500,
      errorCode: 'internal_error',
    });
  });

  test('C1: a never-settling host service answers the deterministic timeout envelope, then the server stays healthy', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p22c-hang', fixturePath: HANG_APP_JSON, ports: [port] });
    let server: DevServer | undefined;
    try {
      server = await startHangServer(scenario, 250);

      const warm = await server.stats();
      const control = await dispatch(port, '/host/greet', { name: 'p22' });
      expect(control.status, 'healthy control dispatch stays 200 on the same server').toBe(200);

      const hangVerdict = await verdictWithin(
        dispatch(port, '/host/hangForever', { name: 'p22' }),
        5000,
      );
      expect(
        hangVerdict.kind,
        'a never-settling service must answer deterministically, not hang',
      ).toBe('answered');
      expect(hangVerdict.status, 'timeout face is 504').toBe(504);
      expect(hangVerdict.body, 'timeout envelope is the byte-stable code-only body').toBe(
        '{"error":"host_dispatch_timeout"}',
      );

      const after = server.stats();
      expect(after.businessDispatches - warm.businessDispatches, 'only the control dispatch counted').toBe(1);
      expect(after.unregisteredRejects - warm.unregisteredRejects, 'timeout is not a 404 reject').toBe(0);

      const recovered = await dispatch(port, '/host/greet', { name: 'p22-after' });
      expect(recovered.status, 'executor is not poisoned by the timed-out dispatch').toBe(200);
    } finally {
      if (server) await server.close();
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });

  test('C1b: the executor wall-clock deadline answers deterministically when the gateway backend never settles', async () => {
    const port = await pickPort(PORT_BAND);
    const scenario = makeScenario({ name: 'p22c-stall', fixturePath: HANG_APP_JSON, ports: [port] });
    let server: DevServer | undefined;
    let gateway: LoaderGateway | undefined;
    try {
      await buildApp({
        appJsonPath: scenario.appJsonPath,
        workDir: scenario.workDir,
        pluginDirs: { 'hello-plugin': HANG_PLUGIN_DIR },
      });
      runMigrations(scenario.dbPath);
      prepareDshKernel({ dbPath: scenario.dbPath, workDir: scenario.workDir, version: '0.2.2-rc.4' });
      initHello({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        allowedOrigins: scenario.origins,
      });
      const inner = await createLoaderGateway();
      gateway = {
        dispatch: async (req: LoaderDispatchRequest) => {
          if (req.service === 'hangForever') {
            await new Promise<never>(() => {});
          }
          return await inner.dispatch(req);
        },
        stats: () => inner.stats(),
        lastDispatchModuleSample: () => inner.lastDispatchModuleSample(),
        dispose: () => inner.dispose(),
      };
      server = await startDevServer({
        dbPath: scenario.dbPath,
        workDir: scenario.workDir,
        port: scenario.port,
        gateway,
        hostDispatchTimeoutMs: 250,
      });

      const startedAt = Date.now();
      const stalled = await verdictWithin(
        dispatch(port, '/host/hangForever', { name: 'p22-stall' }),
        8000,
      );
      expect(stalled.kind, 'a never-settling backend must answer, not hang').toBe('answered');
      expect(stalled.status, 'stalled backend face is the deterministic 504').toBe(504);
      expect(stalled.body).toBe('{"error":"host_dispatch_timeout"}');
      expect(Date.now() - startedAt, 'the deadline, not the guard, produced the answer').toBeLessThan(7000);

      const healthy = await dispatch(port, '/host/greet', { name: 'p22-healthy' });
      expect(healthy.status, 'healthy dispatches keep flowing after the deadline fired').toBe(200);
    } finally {
      if (server) await server.close();
      if (gateway) await gateway.dispose().catch(() => {});
      await expectPortBindable(port);
      cleanupScenario(scenario);
    }
  });
});
