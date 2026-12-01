import type {
  DeferredModuleHandle,
  DeferredModuleMeta,
  DeferredMountContext,
  DeferredMountResult,
} from './types.ts';

const MODULE_ID = 'ondemand-inspector';
const MODULE_MODE = 'on-demand' as const;

const meta: DeferredModuleMeta = {
  id: MODULE_ID,
  title: 'On-Demand Inspector',
  mode: MODULE_MODE,
  description: 'Pure frontend draft inspector loaded only when explicitly requested.',
  hostCalls: 0,
};

function buildInspectorSummary(draftText: string): string {
  const charCount = draftText.length;
  const lineCount = draftText.length === 0 ? 0 : draftText.split(/\r?\n/).length;
  return `Inspector ready: ${charCount} char(s), ${lineCount} line(s) (0 host calls).`;
}

export function mount(ctx?: DeferredMountContext | null): DeferredMountResult {
  const target = ctx?.container ?? ctx?.hostElement ?? null;
  const draftText = typeof ctx?.draftText === 'string' ? ctx.draftText : '';
  const summary = buildInspectorSummary(draftText);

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
