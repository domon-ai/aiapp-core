import type {
  DeferredModuleHandle,
  DeferredModuleMeta,
  DeferredMountContext,
  DeferredMountResult,
} from './types.ts';

const MODULE_ID = 'auto-shortcuts';
const MODULE_MODE = 'auto' as const;

const meta: DeferredModuleMeta = {
  id: MODULE_ID,
  title: 'Auto Shortcuts',
  mode: MODULE_MODE,
  description: 'Pure frontend keyboard shortcut hints loaded automatically after handoff.',
  hostCalls: 0,
};

const SHORTCUT_SUMMARY = 'Shortcuts ready: Ctrl/Cmd+Enter Analyze Draft (0 host calls).';

export function mount(ctx?: DeferredMountContext | null): DeferredMountResult {
  const target = ctx?.container ?? ctx?.hostElement ?? null;

  if (target !== null && typeof target.setAttribute === 'function') {
    target.setAttribute('data-deferred-module', MODULE_ID);
    target.setAttribute('data-deferred-mode', MODULE_MODE);
    target.textContent = SHORTCUT_SUMMARY;
  }

  return {
    ok: true,
    id: MODULE_ID,
    mode: MODULE_MODE,
    mounted: target !== null,
    summary: SHORTCUT_SUMMARY,
    hostCalls: 0,
  };
}

export const deferredModule: DeferredModuleHandle = {
  id: MODULE_ID,
  mode: MODULE_MODE,
  meta,
  mount,
};
