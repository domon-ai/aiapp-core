import type { Context } from '@deepseek-ai/cordis';
import { installParityModuleLoader, type LocaleFace } from './runtime-bridge.js';
import { UPSTREAM_SHORTCUTS_BUNDLES } from './upstream-shortcuts.generated.js';

export interface ShortcutsContributionHost {
  ctx: Context;
  localeService: LocaleFace;
  sharedModules?: Partial<Record<string, unknown>>;
  root?: HTMLElement;
  signal?: AbortSignal;
}

export interface ShortcutsBundleDigest {
  id: string;
  version: string;
  sizeBytes: number;
  sha256: string;
}

export interface ShortcutsReadinessSnapshot {
  active: boolean;
  mountGeneration: number;
  catalogCommandIds: string[];
  shortcutsOpenRegistered: boolean;
  registeredSlots: Array<{ name: string; id: string }>;
  registrationCount: number;
  disposalCount: number;
  scopeDisposed: boolean;
  bundleDigests: ShortcutsBundleDigest[];
}

export interface ShortcutsContributionHandle {
  unmount: () => Promise<void>;
  dispose: () => Promise<void>;
  getReadiness: () => ShortcutsReadinessSnapshot;
}

interface CordisPluginModule {
  inject?: readonly string[];
  apply: (ctx: Context) => void;
}

const mountGenerations = new WeakMap<Context, number>();

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) {
    return;
  }
  if (signal.reason instanceof Error) {
    throw signal.reason;
  }
  throw new DOMException(
    typeof signal.reason === 'string' ? signal.reason : 'The operation was aborted.',
    'AbortError',
  );
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function mountContribution(
  host: ShortcutsContributionHost,
): Promise<ShortcutsContributionHandle> {
  throwIfAborted(host.signal);

  const mountGeneration = (mountGenerations.get(host.ctx) ?? 0) + 1;
  mountGenerations.set(host.ctx, mountGeneration);

  const loader = installParityModuleLoader(host.sharedModules);
  const bundleDigests: ShortcutsBundleDigest[] = [];

  for (const bundle of UPSTREAM_SHORTCUTS_BUNDLES) {
    const actualSha = await sha256Hex(bundle.source);
    throwIfAborted(host.signal);
    if (actualSha !== bundle.sha256) {
      throw new Error(
        `[shortcuts-contribution] Runtime SHA-256 mismatch for ${bundle.id}: expected ${bundle.sha256}, got ${actualSha}`,
      );
    }
    const fn = new Function(bundle.source);
    fn();
    bundleDigests.push({
      id: bundle.id,
      version: bundle.version,
      sizeBytes: bundle.sizeBytes,
      sha256: actualSha,
    });
  }

  throwIfAborted(host.signal);

  const shortcutsMod = loader.require('@deepseek-ai/dsh-client-shortcuts') as CordisPluginModule;
  const uiShortcutsMod = loader.require('@deepseek-ai/dsh-client-ui-shortcuts') as CordisPluginModule;

  const registeredSlots: Array<{ name: string; id: string }> = [];
  let registrationCount = 0;
  let disposalCount = 0;
  let scopeDisposed = false;
  let disposePromise: Promise<void> | null = null;

  const slotsService = (host.ctx as unknown as {
    slots?: {
      register: (
        options: { name: string; id: string; [key: string]: unknown },
        component: unknown,
      ) => () => void;
    };
  }).slots;

  const originalRegister = slotsService?.register;
  let trackingActive = true;

  if (slotsService && typeof originalRegister === 'function') {
    slotsService.register = (options, component) => {
      const innerDispose = originalRegister.call(slotsService, options, component);
      if (!trackingActive) {
        return innerDispose;
      }
      const entry = { name: String(options.name), id: String(options.id) };
      registeredSlots.push(entry);
      registrationCount += 1;

      let entryDisposed = false;
      return () => {
        if (!entryDisposed) {
          entryDisposed = true;
          const idx = registeredSlots.indexOf(entry);
          if (idx !== -1) {
            registeredSlots.splice(idx, 1);
          }
          disposalCount += 1;
        }
        innerDispose();
      };
    };
  }

  let childScope: { dispose: () => Promise<void> | void } | undefined;
  try {
    const scope = host.ctx.plugin(async (scopeCtx: Context) => {
      throwIfAborted(host.signal);
      if (!(scopeCtx as unknown as { locale?: unknown }).locale && host.localeService) {
        scopeCtx.provide('locale', host.localeService);
      }
      await scopeCtx.plugin(shortcutsMod);
      throwIfAborted(host.signal);
      await scopeCtx.plugin(uiShortcutsMod);
      throwIfAborted(host.signal);
    });
    childScope = scope as unknown as { dispose: () => Promise<void> | void };
    await scope;
    throwIfAborted(host.signal);
  } catch (err) {
    try {
      await childScope?.dispose();
    } finally {
      scopeDisposed = true;
    }
    throw err;
  } finally {
    trackingActive = false;
    if (slotsService && originalRegister) {
      slotsService.register = originalRegister;
    }
  }

  const getReadiness = (): ShortcutsReadinessSnapshot => {
    const shortcutsService = (host.ctx as unknown as {
      shortcuts?: {
        catalog?: {
          getSnapshot: () => readonly Array<{ id: string }>;
        };
      };
    }).shortcuts;
    const catalogEntries = shortcutsService?.catalog?.getSnapshot() ?? [];
    const catalogCommandIds = catalogEntries.map((entry) => entry.id);

    return {
      active: !scopeDisposed && disposePromise === null,
      mountGeneration,
      catalogCommandIds,
      shortcutsOpenRegistered: catalogCommandIds.includes('shortcuts.open'),
      registeredSlots: registeredSlots.map((slot) => ({ ...slot })),
      registrationCount,
      disposalCount,
      scopeDisposed,
      bundleDigests: bundleDigests.map((digest) => ({ ...digest })),
    };
  };

  const dispose = (): Promise<void> => {
    if (disposePromise) {
      return disposePromise;
    }
    disposePromise = (async () => {
      const globalObj = globalThis as unknown as {
        __AIAPP_SHORTCUTS_READINESS__?: () => ShortcutsReadinessSnapshot;
      };
      if (globalObj.__AIAPP_SHORTCUTS_READINESS__ === getReadiness) {
        delete globalObj.__AIAPP_SHORTCUTS_READINESS__;
      }
      try {
        await childScope?.dispose();
      } finally {
        scopeDisposed = true;
      }
    })();
    return disposePromise;
  };

  (globalThis as unknown as {
    __AIAPP_SHORTCUTS_READINESS__?: () => ShortcutsReadinessSnapshot;
  }).__AIAPP_SHORTCUTS_READINESS__ = getReadiness;

  return {
    unmount: dispose,
    dispose,
    getReadiness,
  };
}

export const mount = mountContribution;
export default mountContribution;
