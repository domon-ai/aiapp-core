// P25 Seat 1 — Facet C: dispatch fault isolation matrix over ONE shared
// loader gateway (three executors = three plugins A/B/C in one runtime).
// - C1: a poison plugin's faults (handler throw, never-settling hang) do not
//   cross the executor boundary: B and C keep dispatching normally through the
//   SAME gateway while A fails, and their counters only ever move for their
//   own calls.
// - C2: fault counter discipline on the poisoned executor — a handler throw is
//   a business dispatch (dispatches/loaderCalls/lastDispatch move), a timeout
//   is a binding failure (zero counter movement, lastDispatch untouched), a
//   404 unknown op increments only unregisteredRejects.
// - C3: a faulted channel is not permanently half-dead — after throws,
//   timeouts, and a throw-once handler, the SAME executor dispatches again
//   successfully.
// - C4: the executor counter surface is frozen (no invented breaker state):
//   `info()` exposes exactly the documented keys.
// Port band 19900-19909 (AIAPP_TEST_PORT_BAND) — no server is bound here, the
// matrix runs on the real workerd gateway directly.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import {
  HostDispatchFailed,
  HostDispatchTimeout,
  HostExecutor,
} from '../src/runtime/execute.js';
import type { HostDispatchInfo } from '../src/runtime/execute.js';
import { createLoaderGateway } from '../src/runtime/loader/index.js';
import type { LoaderGateway } from '../src/runtime/loader/index.js';

const POISON_SOURCE = [
  'export default { services: {',
  '  ping: async () => ({ ok: true, from: "A" }),',
  '  boom: async () => { throw new Error("poison-A exploded"); },',
  '  flaky: (function () {',
  '    let calls = 0;',
  '    return async () => {',
  '      calls += 1;',
  '      if (calls === 1) throw new Error("flaky first call fails");',
  '      return { ok: true, calls };',
  '    };',
  '  })(),',
  '  hang: async () => { await new Promise(() => {}); },',
  '} };',
].join('\n');

const HEALTHY_B_SOURCE = 'export default { services: { ping: async () => ({ ok: true, from: "B" }) } };';
const HEALTHY_C_SOURCE = 'export default { services: { ping: async () => ({ ok: true, from: "C" }) } };';

interface MatrixFixture {
  readonly a: HostExecutor;
  readonly b: HostExecutor;
  readonly c: HostExecutor;
  dispose(): Promise<void>;
}

async function startMatrix(): Promise<MatrixFixture> {
  const scratch = mkdtempSync(path.join(tmpdir(), 'p25-seat1-isolation-'));
  const artifactsDir = path.join(scratch, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true });

  function writeArtifact(source: string): string {
    const bytes = Buffer.from(source, 'utf8');
    const hex = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(path.join(artifactsDir, hex), bytes);
    return hex;
  }

  const hexA = writeArtifact(POISON_SOURCE);
  const hexB = writeArtifact(HEALTHY_B_SOURCE);
  const hexC = writeArtifact(HEALTHY_C_SOURCE);

  const gateway: LoaderGateway = await createLoaderGateway();
  function executor(appId: string, hex: string, timeoutMs?: number): HostExecutor {
    return new HostExecutor({
      gateway,
      appId,
      environment: 'local',
      kernel: 'aiapp-core@0.1.0',
      workDir: scratch,
      hostDigest: `sha256:${hex}`,
      hostInterfaceVersion: 1,
      ...(timeoutMs !== undefined ? { dispatchTimeoutMs: timeoutMs } : {}),
    });
  }

  const a = executor('p25-iso-a', hexA, 500);
  const b = executor('p25-iso-b', hexB);
  const c = executor('p25-iso-c', hexC);

  return {
    a,
    b,
    c,
    async dispose(): Promise<void> {
      await a.dispose();
      await b.dispose();
      await c.dispose();
      await gateway.dispose();
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}

function snapshotCounters(info: HostDispatchInfo): string {
  return JSON.stringify({ ...info, lastDispatch: null }) + '|' + JSON.stringify(info.lastDispatch);
}

test.describe('P25 Facet C1: isolation matrix (poison A, healthy B/C, one gateway)', () => {
  test('A handler-throw and A hang do not cross to B/C; every executor recovers', async () => {
    const fx = await startMatrix();
    try {
      expect(await fx.a.dispatch('ping', {})).toMatchObject({ ok: true, from: 'A' });
      expect(await fx.b.dispatch('ping', {})).toMatchObject({ ok: true, from: 'B' });
      expect(await fx.c.dispatch('ping', {})).toMatchObject({ ok: true, from: 'C' });

      const bBefore = fx.b.info();
      const cBefore = fx.c.info();

      await expect(fx.a.dispatch('boom', {})).rejects.toBeInstanceOf(HostDispatchFailed);

      expect(await fx.b.dispatch('ping', {})).toMatchObject({ ok: true, from: 'B' });
      expect(await fx.c.dispatch('ping', {})).toMatchObject({ ok: true, from: 'C' });
      const bAfterThrow = fx.b.info();
      const cAfterThrow = fx.c.info();
      expect(bAfterThrow.dispatches).toBe(bBefore.dispatches + 1);
      expect(bAfterThrow.loads).toBe(1);
      expect(cAfterThrow.dispatches).toBe(cBefore.dispatches + 1);
      expect(cAfterThrow.unregisteredRejects).toBe(cBefore.unregisteredRejects);

      const aBeforeTimeout = snapshotCounters(fx.a.info());
      let timeoutErr: unknown;
      try {
        await fx.a.dispatch('hang', {});
      } catch (err) {
        timeoutErr = err;
      }
      expect(timeoutErr, 'a never-settling handler must surface the deterministic timeout').toBeInstanceOf(HostDispatchTimeout);
      if (timeoutErr instanceof HostDispatchTimeout) {
        expect(
          ['wall-clock-deadline', 'backend-runtime-cancel'],
          'the timeout face is one deterministic source, never a raw 500',
        ).toContain(timeoutErr.source.kind);
      }

      expect(snapshotCounters(fx.a.info())).toBe(aBeforeTimeout);
      expect(await fx.b.dispatch('ping', {})).toMatchObject({ ok: true });
      expect(await fx.c.dispatch('ping', {})).toMatchObject({ ok: true });

      expect(await fx.a.dispatch('ping', {})).toMatchObject({ ok: true, from: 'A' });
    } finally {
      await fx.dispose();
    }
  });

  test('B and C counters never move while A faults (failure does not leak across executors)', async () => {
    const fx = await startMatrix();
    try {
      expect(await fx.b.dispatch('ping', {})).toMatchObject({ ok: true });
      expect(await fx.c.dispatch('ping', {})).toMatchObject({ ok: true });
      const bBefore = snapshotCounters(fx.b.info());
      const cBefore = snapshotCounters(fx.c.info());

      await expect(fx.a.dispatch('boom', {})).rejects.toBeInstanceOf(HostDispatchFailed);
      try {
        await fx.a.dispatch('hang', {});
        throw new Error('hang must time out');
      } catch (err) {
        expect(err).toBeInstanceOf(HostDispatchTimeout);
      }
      await expect(fx.a.dispatch('boom', {})).rejects.toBeInstanceOf(HostDispatchFailed);

      expect(snapshotCounters(fx.b.info())).toBe(bBefore);
      expect(snapshotCounters(fx.c.info())).toBe(cBefore);
      expect(await fx.b.dispatch('ping', {})).toMatchObject({ ok: true });
      expect(await fx.c.dispatch('ping', {})).toMatchObject({ ok: true });
    } finally {
      await fx.dispose();
    }
  });
});

test.describe('P25 Facet C2: fault counter discipline on the poisoned executor', () => {
  test('a handler throw is a business dispatch (counters + lastDispatch evidence)', async () => {
    const fx = await startMatrix();
    try {
      expect(await fx.a.dispatch('ping', {})).toMatchObject({ ok: true });
      const before = fx.a.info();
      await expect(fx.a.dispatch('boom', {})).rejects.toBeInstanceOf(HostDispatchFailed);
      const after = fx.a.info();
      expect(after.dispatches).toBe(before.dispatches + 1);
      expect(after.businessDispatches).toBe(before.businessDispatches + 1);
      expect(after.loaderCalls).toBe(before.loaderCalls + 1);
      expect(after.loads).toBe(1);
      expect(after.lastDispatch).not.toBeNull();
      expect(after.lastDispatch?.service).toBe('boom');
      expect(after.lastDispatch?.status).toBe(500);
      expect(after.lastDispatch?.businessHandlerInvoked).toBe(true);
    } finally {
      await fx.dispose();
    }
  });

  test('a 404 unknown op increments only unregisteredRejects (zero business execution)', async () => {
    const fx = await startMatrix();
    try {
      expect(await fx.a.dispatch('ping', {})).toMatchObject({ ok: true });
      const before = fx.a.info();
      await expect(fx.a.dispatch('no-such-op', {})).rejects.toBeInstanceOf(Error);
      const after = fx.a.info();
      expect(after.unregisteredRejects).toBe(before.unregisteredRejects + 1);
      expect(after.dispatches).toBe(before.dispatches);
      expect(after.loaderCalls).toBe(before.loaderCalls + 1);
      expect(after.lastDispatch?.service).toBe('no-such-op');
      expect(after.lastDispatch?.businessHandlerInvoked).toBe(false);
    } finally {
      await fx.dispose();
    }
  });
});

test.describe('P25 Facet C3: a faulted channel is not permanently half-dead', () => {
  test('a throw-once handler recovers on the SAME executor; healthy services interleave', async () => {
    const fx = await startMatrix();
    try {
      await expect(fx.a.dispatch('flaky', {})).rejects.toBeInstanceOf(HostDispatchFailed);
      expect(await fx.a.dispatch('ping', {})).toMatchObject({ ok: true });
      const recovered = (await fx.a.dispatch('flaky', {})) as { ok?: boolean; calls?: number } | undefined;
      expect(recovered).toMatchObject({ ok: true, calls: 2 });
      expect(await fx.a.dispatch('ping', {})).toMatchObject({ ok: true });
    } finally {
      await fx.dispose();
    }
  });

  test('after a wall-clock timeout the executor dispatches again (no sticky poison)', async () => {
    const fx = await startMatrix();
    try {
      try {
        await fx.a.dispatch('hang', {});
        throw new Error('hang must time out');
      } catch (err) {
        expect(err).toBeInstanceOf(HostDispatchTimeout);
      }
      expect(await fx.a.dispatch('ping', {})).toMatchObject({ ok: true, from: 'A' });
      expect(await fx.b.dispatch('ping', {})).toMatchObject({ ok: true, from: 'B' });
    } finally {
      await fx.dispose();
    }
  });
});

test.describe('P25 Facet C4: the executor counter surface is frozen (no breaker state)', () => {
  test('info() exposes exactly the documented keys, even after faults', async () => {
    const fx = await startMatrix();
    try {
      await expect(fx.a.dispatch('boom', {})).rejects.toBeInstanceOf(HostDispatchFailed);
      try {
        await fx.a.dispatch('hang', {});
      } catch {
        // deterministic timeout already pinned elsewhere
      }
      expect(Object.keys(fx.a.info()).sort()).toEqual([
        'businessDispatches',
        'dispatches',
        'lastDispatch',
        'loaderCalls',
        'loads',
        'unregisteredRejects',
      ]);
      expect(Object.keys(fx.a.info().lastDispatch ?? {}).sort()).toEqual([
        'adapterGraphDigest',
        'businessHandlerInvoked',
        'executedKernelDigest',
        'hostKey',
        'moduleGraphDigest',
        'modules',
        'releaseId',
        'responseSnippet',
        'runtime',
        'service',
        'status',
      ]);
    } finally {
      await fx.dispose();
    }
  });
});
