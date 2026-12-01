export type DeferredMode = 'auto' | 'on-demand';

export interface DeferredActivationContext {
  readonly viewId?: string;
  readonly container?: HTMLElement | null;
  readonly draft?: string;
  readonly targetWindow?: Window | null;
  readonly targetDocument?: Document | null;
  getDraft?: () => string;
  onTriggerFirstAction?: () => void;
}

export interface DeferredActivationResult {
  cleanup?: () => void;
  summary: string;
}

export interface DeferredModuleSpec {
  readonly id: string;
  readonly mode: DeferredMode;
  readonly description: string;
  activate(ctx?: DeferredActivationContext): DeferredActivationResult;
}

/**
 * Resolves the current draft text from an activation context, falling back to
 * the active draft textarea in the DOM when available.
 */
export function resolveDraftText(ctx?: DeferredActivationContext): string {
  if (ctx?.getDraft) {
    return ctx.getDraft();
  }
  if (typeof ctx?.draft === 'string') {
    return ctx.draft;
  }
  const doc = ctx?.targetDocument ?? (typeof document !== 'undefined' ? document : null);
  if (!doc) {
    return '';
  }
  const reactInput = doc.getElementById('react-draft-input') as HTMLTextAreaElement | null;
  if (reactInput) {
    return reactInput.value;
  }
  const staticInput = doc.getElementById('draft-input') as HTMLTextAreaElement | null;
  return staticInput ? staticInput.value : '';
}

/**
 * Null-safe `view` mount adapter so deferred modules remain compatible with
 * both direct `deferredModule.activate(ctx)` calls and standard `mount(ctx)`.
 */
export function mountDeferredModule(
  spec: DeferredModuleSpec,
  ctx?: DeferredActivationContext,
): (() => void) | undefined {
  const result = spec.activate(ctx);
  if (ctx?.container) {
    ctx.container.textContent = result.summary;
  }
  return result.cleanup;
}
