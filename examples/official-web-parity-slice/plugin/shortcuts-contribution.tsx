import type { Context } from '@deepseek-ai/cordis';
import { installParityModuleLoader, type LocaleFace } from './runtime-bridge.js';
import { UPSTREAM_SHORTCUTS_BUNDLES } from './upstream-shortcuts.generated.js';

export interface ShortcutsContributionHost {
  ctx: Context;
  localeService: LocaleFace;
  sharedModules?: Partial<Record<string, unknown>>;
  root?: HTMLElement;
}

export interface ShortcutsBundleDigest {
  id: string;
  version: string;
  sizeBytes: number;
  sha256: string;
}

export interface ShortcutsReadinessSnapshot {
  catalogCommandIds: string[];
  shortcutsOpenRegistered: boolean;
  registeredSlots: Array<{ name: string; id: string }>;
  registrationCount: number;
  disposalCount: number;
  bundleDigests: ShortcutsBundleDigest[];
}

export interface ShortcutsContributionHandle {
  unmount: () => void;
  dispose: () => void;
  getReadiness: () => ShortcutsReadinessSnapshot;
}

interface CordisPluginModule {
  inject?: readonly string[];
  apply: (ctx: Context) => void;
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function mountContribution(
  host: ShortcutsContributionHost,
): Promise<ShortcutsContributionHandle> {
  const loader = installParityModuleLoader(host.sharedModules);
  const bundleDigests: ShortcutsBundleDigest[] = [];

  for (const bundle of UPSTREAM_SHORTCUTS_BUNDLES) {
    const actualSha = await sha256Hex(bundle.source);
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

  const shortcutsMod = loader.require('@deepseek-ai/dsh-client-shortcuts') as CordisPluginModule;
  const uiShortcutsMod = loader.require('@deepseek-ai/dsh-client-ui-shortcuts') as CordisPluginModule;

  const registeredSlots: Array<{ name: string; id: string }> = [];
  let registrationCount = 0;
  let disposalCount = 0;
  let disposed = false;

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

  let childScope: { dispose: () => void } | undefined;
  try {
    const scope = host.ctx.plugin(async (scopeCtx: Context) => {
      if (!(scopeCtx as unknown as { locale?: unknown }).locale && host.localeService) {
        scopeCtx.provide('locale', host.localeService);
      }
      await scopeCtx.plugin(shortcutsMod);
      await scopeCtx.plugin(uiShortcutsMod);
    });
    childScope = scope;
    await scope;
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
      catalogCommandIds,
      shortcutsOpenRegistered: catalogCommandIds.includes('shortcuts.open'),
      registeredSlots: registeredSlots.map((slot) => ({ ...slot })),
      registrationCount,
      disposalCount,
      bundleDigests: bundleDigests.map((digest) => ({ ...digest })),
    };
  };

  const dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    const globalObj = globalThis as unknown as {
      __AIAPP_SHORTCUTS_READINESS__?: () => ShortcutsReadinessSnapshot;
    };
    if (globalObj.__AIAPP_SHORTCUTS_READINESS__ === getReadiness) {
      delete globalObj.__AIAPP_SHORTCUTS_READINESS__;
    }
    const beforeDisposalCount = disposalCount;
    childScope?.dispose();
    if (disposalCount === beforeDisposalCount) {
      disposalCount += 1;
    }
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
