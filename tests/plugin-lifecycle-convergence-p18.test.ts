// P18 Seat 1 — Face A/B: dynamic plugin lifecycle convergence (pure machine).
// Real unit tests through the playwright runner (no browser), mirroring
// tests/plugin-layers/plugin-layers.contract.test.ts.
import { expect, test } from '@playwright/test';

import { digestOf } from '../src/contracts/hash.js';
import {
  createDynamicPluginRuntimeSlot,
  dynamicPluginKey,
  executeIsolatedDynamicPluginLoad,
  parseContentDigest,
  parsePluginLayerContract,
  transitionDynamicPluginSlot,
} from '../src/contracts/plugin-layers.js';
import type {
  DynamicFeaturePluginContract,
  DynamicPluginRuntimeSlot,
} from '../src/contracts/plugin-layers.js';

const DIGEST_ALPHA = parseContentDigest(digestOf('export const alpha = 1;'));
const DIGEST_BETA = parseContentDigest(digestOf('export const beta = 2;'));

function layer2Contract(overrides?: Record<string, unknown>): DynamicFeaturePluginContract {
  const parsed = parsePluginLayerContract({
    kind: 'layer2:runtime-dynamic-feature',
    schemaVersion: 1,
    layer: 2,
    packageId: '@aiapp/p18-widget',
    version: '1.0.0',
    exportName: 'widgetView',
    exportKind: 'view',
    assembly: {
      via: 'assembledExports',
      asRole: 'view',
      artifactDigest: DIGEST_ALPHA,
      viewId: 'p18-widget',
      viewLabel: 'P18 Widget',
    },
    loadStrategy: 'lazy-on-demand',
    hotToggle: true,
    faultIsolation: { scope: 'single-plugin', preservesHostState: true, independentRetry: true },
    sharedExternals: [],
    ...overrides,
  });
  if (parsed.kind !== 'layer2:runtime-dynamic-feature') {
    throw new Error(`fixture must parse as layer2, got ${parsed.kind}`);
  }
  return parsed;
}

function slotMap(contract: DynamicFeaturePluginContract): Map<string, DynamicPluginRuntimeSlot> {
  return new Map([[dynamicPluginKey(contract), createDynamicPluginRuntimeSlot(contract)]]);
}

function disableIn(
  slots: ReadonlyMap<string, DynamicPluginRuntimeSlot>,
  key: string,
): ReadonlyMap<string, DynamicPluginRuntimeSlot> {
  const next = new Map(slots);
  next.set(key, transitionDynamicPluginSlot({ slot: slots.get(key)!, event: { kind: 'disable' } }));
  return next;
}

test.describe('P18 Face A: lifecycle idempotency & terminal transition refusal', () => {
  test('enable on enabled and disable on disabled are idempotent (same slot object)', async () => {
    const contract = layer2Contract();
    const key = dynamicPluginKey(contract);
    let slots: ReadonlyMap<string, DynamicPluginRuntimeSlot> = slotMap(contract);

    const loaded = await executeIsolatedDynamicPluginLoad({
      hostState: {},
      readCurrentSlots: () => slots,
      pluginKey: key,
      trigger: 'enable',
      loadModule: () => DIGEST_ALPHA,
    });
    slots = loaded.slots;
    expect(slots.get(key)?.state.kind).toBe('enabled');
    const enabledSlot = slots.get(key)!;
    expect(enabledSlot.state.kind).toBe('enabled');

    const enableAgain = await executeIsolatedDynamicPluginLoad({
      hostState: {},
      readCurrentSlots: () => slots,
      pluginKey: key,
      trigger: 'enable',
      loadModule: () => {
        throw new Error('must not load: enable on enabled is idempotent');
      },
    });
    expect(enableAgain.updatedSlot).toBe(enabledSlot);
    expect(enableAgain.updatedSlot.state.kind).toBe('enabled');

    const disableOnce = transitionDynamicPluginSlot({ slot: enabledSlot, event: { kind: 'disable' } });
    expect(disableOnce.state.kind).toBe('disabled');
    const disableAgain = transitionDynamicPluginSlot({ slot: disableOnce, event: { kind: 'disable' } });
    expect(disableAgain).toBe(disableOnce);
    expect(disableAgain.state.kind).toBe('disabled');
    if (disableAgain.state.kind === 'disabled') {
      expect(disableAgain.state.cachedModuleDigest).toBe(DIGEST_ALPHA);
    }

    const retryOnDisabled = transitionDynamicPluginSlot({ slot: disableAgain, event: { kind: 'retry' } });
    expect(retryOnDisabled).toBe(disableAgain);
  });

  test('retry on a non-retryable error refuses the transition (same slot object)', async () => {
    const contract = layer2Contract();
    const key = dynamicPluginKey(contract);
    let slots: ReadonlyMap<string, DynamicPluginRuntimeSlot> = slotMap(contract);

    const failed = await executeIsolatedDynamicPluginLoad({
      hostState: { draft: 'keep' },
      readCurrentSlots: () => slots,
      pluginKey: key,
      trigger: 'enable',
      loadModule: () => {
        throw new Error('simulated mount crash');
      },
    });
    slots = failed.slots;
    const errorSlot = failed.updatedSlot;
    expect(errorSlot.state.kind).toBe('error');
    if (errorSlot.state.kind === 'error') {
      expect(errorSlot.state.retryable).toBe(true);
      expect(errorSlot.state.hostStatePreserved).toBe(true);
      const nonRetryableSlot: DynamicPluginRuntimeSlot = {
        ...errorSlot,
        state: { ...errorSlot.state, retryable: false } as typeof errorSlot.state,
      };
      const retryRefused = transitionDynamicPluginSlot({
        slot: nonRetryableSlot,
        event: { kind: 'retry' },
      });
      expect(retryRefused).toBe(nonRetryableSlot);
    }
    expect((failed.hostState as { draft: string }).draft).toBe('keep');
    expect(slots.get(key)?.state.kind).toBe('error');
  });

  test('disable committed during loading wins over the stale in-flight load events', () => {
    const contract = layer2Contract();
    const key = dynamicPluginKey(contract);
    const slots = slotMap(contract);

    const loadingSlot = transitionDynamicPluginSlot({
      slot: slots.get(key)!,
      event: { kind: 'enable' },
    });
    expect(loadingSlot.state.kind).toBe('loading');
    if (loadingSlot.state.kind !== 'loading') throw new Error('unreachable');
    const epoch = loadingSlot.state.epoch;

    const disabled = transitionDynamicPluginSlot({ slot: loadingSlot, event: { kind: 'disable' } });
    expect(disabled.state.kind).toBe('disabled');
    expect(disabled.state.epoch).toBe(epoch + 1);

    const staleLoadSucceeded = transitionDynamicPluginSlot({
      slot: disabled,
      event: { kind: 'load-succeeded', epoch, moduleDigest: DIGEST_BETA },
    });
    expect(staleLoadSucceeded).toBe(disabled);
    expect(staleLoadSucceeded.state.kind).toBe('disabled');

    const staleLoadFailed = transitionDynamicPluginSlot({
      slot: disabled,
      event: {
        kind: 'load-failed',
        epoch,
        errorCode: 'mount-threw',
        message: 'late failure',
        retryable: true,
      },
    });
    expect(staleLoadFailed).toBe(disabled);
    expect(staleLoadFailed.state.kind).toBe('disabled');
  });
});

test.describe('P18 Face B: disable committed inside the load window is immediate (no cache grace)', () => {
  test('in-flight load succeeding after a mid-window disable converges to disabled (no enabled residue)', async () => {
    const contract = layer2Contract();
    const key = dynamicPluginKey(contract);
    let live: ReadonlyMap<string, DynamicPluginRuntimeSlot> = slotMap(contract);

    const result = await executeIsolatedDynamicPluginLoad({
      hostState: { draft: 'keep' },
      readCurrentSlots: () => live,
      pluginKey: key,
      trigger: 'enable',
      loadModule: async () => {
        live = disableIn(live, key);
        return DIGEST_BETA;
      },
    });

    const converged = result.slots.get(key)!;
    expect(converged.state.kind, 'disable 提交后必须立刻生效：在途 load 不得复活插件').toBe('disabled');
    expect(result.updatedSlot).toBe(converged);
    if (converged.state.kind === 'disabled') {
      expect(converged.state.cachedModuleDigest, 'idle->loading 从未启用，禁用不得携带模块缓存').toBeNull();
    }
    expect((result.hostState as { draft: string }).draft).toBe('keep');
  });

  test('in-flight load failing after a mid-window disable converges to disabled (error outcome discarded)', async () => {
    const contract = layer2Contract();
    const key = dynamicPluginKey(contract);
    let live: ReadonlyMap<string, DynamicPluginRuntimeSlot> = slotMap(contract);

    const result = await executeIsolatedDynamicPluginLoad({
      hostState: { draft: 'keep' },
      readCurrentSlots: () => live,
      pluginKey: key,
      trigger: 'enable',
      loadModule: async () => {
        live = disableIn(live, key);
        throw new Error('late mount crash');
      },
    });

    const converged = result.slots.get(key)!;
    expect(converged.state.kind, '失败结果同样必须被禁用裁决收敛').toBe('disabled');
    expect(result.updatedSlot).toBe(converged);
    expect((result.hostState as { draft: string }).draft).toBe('keep');
  });

  test('disable-then-re-enable inside the load window makes the stale outcome discard (newer attempt owns the slot)', async () => {
    const contract = layer2Contract();
    const key = dynamicPluginKey(contract);
    let live: ReadonlyMap<string, DynamicPluginRuntimeSlot> = slotMap(contract);

    const result = await executeIsolatedDynamicPluginLoad({
      hostState: {},
      readCurrentSlots: () => live,
      pluginKey: key,
      trigger: 'enable',
      loadModule: async () => {
        const next = new Map(live);
        const disabled = transitionDynamicPluginSlot({ slot: next.get(key)!, event: { kind: 'disable' } });
        next.set(key, transitionDynamicPluginSlot({ slot: disabled, event: { kind: 'enable' } }));
        live = next;
        return DIGEST_BETA;
      },
    });

    const current = live.get(key)!;
    expect(current.state.kind).toBe('loading');
    expect(result.slots).toBe(live);
    expect(result.updatedSlot.state.kind, '旧 epoch 的 load 不得写进新 attempt 的槽位').toBe('loading');
  });
});
