import type {
  DeferredModuleHandle,
  DeferredModuleMeta,
  DeferredMountContext,
  DeferredMountResult,
} from './types.ts';

const MODULE_ID = 'auto-outline';
const MODULE_MODE = 'auto' as const;

const meta: DeferredModuleMeta = {
  id: MODULE_ID,
  title: 'Auto Outline',
  mode: MODULE_MODE,
  description: 'Pure frontend outline panel loaded automatically after interactive handoff.',
  hostCalls: 0,
};

function buildOutlineSummary(draftText: string): string {
  const lines = draftText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return 'Auto Outline ready (0 lines, 0 host calls).';
  }
  return `Auto Outline ready (${lines.length} non-empty line(s), 0 host calls).`;
}

export function mount(ctx?: DeferredMountContext | null): DeferredMountResult {
  const target = ctx?.container ?? ctx?.hostElement ?? null;
  const draftText = typeof ctx?.draftText === 'string' ? ctx.draftText : '';
  const summary = buildOutlineSummary(draftText);

  if (target !== null && typeof target.setAttribute === 'function') {
    target.setAttribute('data-deferred-module', MODULE_ID);
    target.setAttribute('data-deferred-mode', MODULE_MODE);
    target.textContent = summary;
  }

  return {
    ok: true,
    id: MODULE_ID,
    mode: MODULE_MODE,
    mounted: target !== null,
    summary,
    hostCalls: 0,
  };
}

export const deferredModule: DeferredModuleHandle = {
  id: MODULE_ID,
  mode: MODULE_MODE,
  meta,
  mount,
};
